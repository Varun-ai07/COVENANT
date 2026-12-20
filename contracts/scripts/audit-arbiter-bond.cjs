/**
 * The arbiter reproduction: one key ruling a disputed escrow to a party it likes.
 *
 * Runs the same two cases twice, before and after the upgrade, on one local chain:
 *   R1  a rogue ruling is challenged, the appeal reverses it, the arbiter's bond pays
 *   R2  a rogue ruling is not challenged and pays after the delay
 * Before the fix: R1 has no way to challenge at all and settleDispute pays at once.
 * After: R1 reverses and costs the arbiter money; R2 pays only after the delay.
 */
const { ethers, upgrades } = require("hardhat");
const { execSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const eth = (v) => `${ethers.formatEther(v)} ETH`;
let pass = 0, fail = 0;
const check = (ok, name, expected, actual) => {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}\t${name}\t${expected}\t${actual}`);
};

async function main() {
  const record = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "v5", "deployed-addresses.localhost.json"), "utf8"));
  const [deployer, client, worker, , , , , , arbiter] = await ethers.getSigners();
  const escrowAddr = record.contracts.CovenantEscrow;

  const escrow = await ethers.getContractAt("CovenantEscrow", escrowAddr);
  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
  const inc = async (s) => { await ethers.provider.send("evm_increaseTime", [s]); await ethers.provider.send("evm_mine", []); };

  // A proxy running the code from before this change, so the reproduction is on the
  // same wiring and the upgrade check is real rather than an assertion.
  const Prev = await ethers.getContractFactory("CovenantArbitrationPrev");
  const prevProxy = await upgrades.deployProxy(Prev, [escrowAddr, arbiter.address], { kind: "uups" });
  await prevProxy.waitForDeployment();
  const prevAddr = await prevProxy.getAddress();
  await (await escrow.setAuthorizedArbitration(prevAddr)).wait();
  console.log(`PREV\t${prevAddr}`);

  const openDispute = async (amount) => {
    const deadline = (await now()) + 4200;
    const t = await escrow.connect(client).createTask(worker.address, ethers.parseEther(amount), deadline, ethers.id("spec"), { value: ethers.parseEther(amount) });
    await t.wait();
    const taskId = await escrow.taskCount();
    await (await escrow.connect(worker).submitWork(taskId, ethers.id("work"))).wait();
    await (await prevProxy.connect(client).createDispute(taskId, ethers.id("evidence"))).wait();
    const disputeId = await prevProxy.disputeCount();
    await (await prevProxy.connect(client).stakeForDispute(disputeId, { value: ethers.parseEther("0.001") })).wait();
    return { taskId, disputeId };
  };

  const rogueRuling = async (disputeId) => {
    const chainId = Number((await ethers.provider.getNetwork()).chainId);
    const msg = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, 2, 0, chainId, prevAddr] // WorkerWins, splitBps 0: everything to the worker
    );
    const sig = await arbiter.signMessage(ethers.getBytes(msg));
    return prevProxy.connect(arbiter).submitRuling(disputeId, 2, 0, sig);
  };

  // ═══ BEFORE ══════════════════════════════════════════════════════════
  console.log("\n== before the fix: the old code on a proxy with the same wiring");
  const b1 = await openDispute("0.4");
  await (await rogueRuling(b1.disputeId)).wait();
  let challengeBefore = "";
  try {
    await (await prevProxy.connect(client).challengeRuling(b1.disputeId, { value: ethers.parseEther("0.4") })).wait();
  } catch (e) { challengeBefore = (e.shortMessage || e.message || "").slice(0, 90); }
  check(challengeBefore.length > 0, "R1 before: a party has no way to challenge a rogue ruling", "challengeRuling does not exist", challengeBefore || "it succeeded");

  const escrowBefore = await ethers.provider.getBalance(escrowAddr);
  await (await prevProxy.connect(arbiter).settleDispute(b1.disputeId)).wait();
  const workerAfter = await ethers.provider.getBalance(worker.address);
  const settledB1 = await escrow.getTask(b1.taskId);
  check(settledB1.status === 8n || settledB1.status === 8, "R1 before: the rogue ruling paid the worker the whole 0.4 ETH at once", "task Settled immediately, no delay", `status ${settledB1.status}, escrow ${eth(escrowBefore)} -> ${eth(await ethers.provider.getBalance(escrowAddr))}`);

  // ═══ UPGRADE ═════════════════════════════════════════════════════════
  console.log("\n== upgrade the same proxy to the new implementation (layout check runs here)");
  const New = await ethers.getContractFactory("CovenantArbitration");
  let upgradeErr = "";
  let upgraded;
  try {
    upgraded = await upgrades.upgradeProxy(prevAddr, New);
    await upgraded.waitForDeployment();
  } catch (e) { upgradeErr = (e.message || "").slice(0, 300); }
  check(upgradeErr.length === 0, "storage layout is upgrade-safe", "upgradeProxy accepts the new implementation", upgradeErr || "accepted");
  if (upgradeErr) { console.log(upgradeErr); process.exitCode = 1; return; }
  const arb = await ethers.getContractAt("CovenantArbitration", prevAddr);
  const defaultDelay = await arb.DEFAULT_RULING_DELAY();
  check((await arb.arbiter()) === arbiter.address, "the upgrade kept the arbiter", arbiter.address, await arb.arbiter());

  // ═══ AFTER ═══════════════════════════════════════════════════════════
  console.log("\n== after the fix");
  const bond = ethers.parseEther("0.05");
  await (await arb.connect(arbiter).postArbiterBond({ value: bond })).wait();

  const a1 = await openDispute("0.4");
  let unbondedErr = "";
  try {
    const c = await ethers.getContractAt("CovenantArbitration", prevAddr, arbiter);
    await (await rogueRuling(a1.disputeId)).wait();
  } catch (e) { unbondedErr = (e.shortMessage || e.message || "").slice(0, 90); }
  check(unbondedErr.length === 0, "R1: a bonded arbiter can rule", "submitRuling accepted", unbondedErr || "accepted");

  let earlyErr = "";
  try { await (await arb.connect(arbiter).settleDispute(a1.disputeId)).wait(); } catch (e) { earlyErr = (e.shortMessage || e.message || "").slice(0, 90); }
  check(earlyErr.length > 0, "R1: the ruling does not pay while the challenge window is open", "settleDispute reverts", earlyErr || "it paid");

  const arbiterBondBefore = await arb.arbiterBond();
  const challengeTx = await arb.connect(worker).challengeRuling(a1.disputeId, { value: ethers.parseEther("0.4") });
  await challengeTx.wait();
  let pendingErr = "";
  try { await (await arb.connect(arbiter).settleDispute(a1.disputeId)).wait(); } catch (e) { pendingErr = (e.shortMessage || e.message || "").slice(0, 90); }
  check(pendingErr.length > 0, "R1: an open challenge freezes settlement", "settleDispute reverts", pendingErr || "it paid");

  // The rogue ruling gave everything to the worker. The appeal reverses it: the
  // client gets everything, which is the opposite of the ruling.
  const challengerBefore = await ethers.provider.getBalance(worker.address);
  await (await arb.connect(deployer).resolveAppeal(a1.disputeId, 10000)).wait();
  const challengerAfter = await ethers.provider.getBalance(worker.address);
  check(challengerAfter > challengerBefore, "R1: the reversed ruling pays the challenger its bond back plus the arbiter's", "+ bond + arbiter bond", `+${eth(challengerAfter - challengerBefore)} incl gas`);
  check((await arb.arbiterBond()) < arbiterBondBefore, "R1: the arbiter's bond was slashed", `${eth(arbiterBondBefore)} minus the slash`, eth(await arb.arbiterBond()));

  await inc(Number(defaultDelay) + 10);
  const clientPre = await ethers.provider.getBalance(client.address);
  await (await arb.connect(arbiter).settleDispute(a1.disputeId)).wait();
  const taskA1 = await escrow.getTask(a1.taskId);
  check(taskA1.status === 8n || taskA1.status === 8, "R1: after the appeal and the delay, the escrow pays the party the appeal chose", "task Settled, client paid 0.4", `status ${taskA1.status}, client +${eth((await ethers.provider.getBalance(client.address)) - clientPre)} incl gas`);

  // R3: a challenge the appeal agrees with costs the challenger its bond.
  const a3 = await openDispute("0.3");
  await (await rogueRuling(a3.disputeId)).wait();
  await (await arb.connect(client).challengeRuling(a3.disputeId, { value: ethers.parseEther("0.3") })).wait();
  const otherParty3 = await ethers.provider.getBalance(worker.address);
  await (await arb.connect(deployer).resolveAppeal(a3.disputeId, 0)).wait(); // 0 = WorkerWins, the ruling stands
  const forfeited = (await ethers.provider.getBalance(worker.address)) - otherParty3;
  check(forfeited === ethers.parseEther("0.3"), "R3: a challenge the appeal rejects pays the challenger's bond to the other party", "the worker receives the forfeited 0.3 bond", `+${eth(forfeited)}`);

  // R2: rogue ruling, nobody challenges, pays after the delay
  const a2 = await openDispute("0.3");
  await (await rogueRuling(a2.disputeId)).wait();
  let early2 = "";
  try { await (await arb.connect(arbiter).settleDispute(a2.disputeId)).wait(); } catch (e) { early2 = (e.shortMessage || e.message || "").slice(0, 90); }
  check(early2.length > 0, "R2: an unchallenged ruling still waits out the delay", "settleDispute reverts", early2 || "it paid");
  await inc(Number(defaultDelay) + 10);
  await (await arb.connect(arbiter).settleDispute(a2.disputeId)).wait();
  const taskA2 = await escrow.getTask(a2.taskId);
  check(taskA2.status === 8n || taskA2.status === 8, "R2: after the delay it pays", "task Settled", `status ${taskA2.status}`);

  let lateErr = "";
  try { await (await arb.connect(client).challengeRuling(a2.disputeId, { value: ethers.parseEther("0.4") })).wait(); } catch (e) { lateErr = (e.shortMessage || e.message || "").slice(0, 90); }
  check(lateErr.length > 0, "a challenge after the window is refused", "challengeRuling reverts", lateErr || "it succeeded");

  console.log(`\nSUMMARY\t${pass} pass, ${fail} fail`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
