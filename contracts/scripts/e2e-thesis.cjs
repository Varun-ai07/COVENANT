// End-to-end proof harness for fix/thesis — run against a local Hardhat node.
//
//   npx hardhat node                       # terminal 1
//   npx hardhat run scripts/e2e-thesis.cjs --network localhost
//
// Prints the numbers for the three failures the thesis describes:
//   1. reputation moves on completion / failure / dispute
//   2. a failing verdict cannot release escrow, a passing one can
//   3. a settled dispute leaves escrow correct, the task terminal and nothing stuck
//
// Nothing here touches a public chain. Every transaction is mined by the local node.

const hre = require("hardhat");
const { ethers, upgrades } = hre;

const HOUR = 60 * 60;
const row = (label, value) => console.log(`    ${label.padEnd(44)} ${value}`);

const VERDICT_TYPES = {
  Verdict: [
    { name: "taskId", type: "uint256" },
    { name: "worker", type: "address" },
    { name: "deliverableHash", type: "bytes32" },
    { name: "score", type: "uint16" },
    { name: "nonce", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
  ],
};

async function main() {
  const [deployer, client, worker, verifier, arbiter, relayer] = await ethers.getSigners();
  console.log(`chainId ${(await ethers.provider.getNetwork()).chainId}  deployer ${deployer.address}`);

  // ── deploy + wire ────────────────────────────────────────────
  const Identity = await ethers.getContractFactory("CovenantIdentity");
  const identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), deployer.address], { kind: "uups" });
  const Escrow = await ethers.getContractFactory("CovenantEscrow");
  const escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
  const Arbitration = await ethers.getContractFactory("CovenantArbitration");
  const arbitration = await upgrades.deployProxy(Arbitration, [await escrow.getAddress(), arbiter.address], { kind: "uups" });

  await escrow.setVerifier(verifier.address);
  await escrow.setAuthorizedArbitration(await arbitration.getAddress());
  await identity.setReputationAuthority(await escrow.getAddress());

  const stake = ethers.parseEther("0.01");
  await identity.connect(worker).register(0, ethers.ZeroHash, { value: stake });
  await identity.connect(client).register(0, ethers.ZeroHash, { value: stake });

  const escrowAddress = await escrow.getAddress();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const domain = { name: "CovenantEscrow", version: "5", chainId, verifyingContract: escrowAddress };

  async function attest(taskId, workerAddress, deliverableHash, score, nonce = 1n) {
    const issuedAt = BigInt((await ethers.provider.getBlock("latest")).timestamp);
    const message = { taskId: BigInt(taskId), worker: workerAddress, deliverableHash, score, nonce, issuedAt };
    const signature = await verifier.signTypedData(domain, VERDICT_TYPES, message);
    const tx = await escrow
      .connect(relayer) // permissionless relay: the signature is the authority
      .submitVerdict(taskId, score, nonce, issuedAt, signature);
    const receipt = await tx.wait();
    const parsed = receipt.logs
      .map((l) => { try { return escrow.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "VerdictSubmitted");
    return parsed ? parsed.args.passed : null;
  }

  async function approval(taskId) {
    const message = ethers.solidityPackedKeccak256(["uint256", "uint256", "address"], [taskId, chainId, escrowAddress]);
    return client.signMessage(ethers.getBytes(message));
  }

  async function newTask(amount, workerAddress = worker.address) {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow.connect(client).createTask(workerAddress, amount, now + 2 * HOUR + 120, ethers.ZeroHash, { value: amount });
    return await escrow.taskCount();
  }

  // ── 1. reputation ────────────────────────────────────────────
  console.log("\n1. REPUTATION — does a finished task move the score?");
  const repStart = await identity.reputationOf(worker.address);
  const t1 = await newTask(ethers.parseEther("0.5"));
  await escrow.connect(worker).submitWork(t1, ethers.ZeroHash);
  await attest(t1, worker.address, ethers.ZeroHash, 88);
  await escrow.connect(client).completeTask(t1, await approval(t1));
  row("worker reputation before", repStart.toString());
  row("worker reputation after completion", (await identity.reputationOf(worker.address)).toString());
  row("client reputation after completion", (await identity.reputationOf(client.address)).toString());

  const t2 = await newTask(ethers.parseEther("0.5"));
  await escrow.connect(worker).submitWork(t2, ethers.ZeroHash);
  await escrow.connect(deployer).failTask(t2, ethers.ZeroHash);
  row("worker reputation after a failed task", (await identity.reputationOf(worker.address)).toString());

  // ── 2. the score gates the money ─────────────────────────────
  console.log("\n2. VERDICT GATE — can a 68/100 release escrow?");
  const t3 = await newTask(ethers.parseEther("0.5"));
  await escrow.connect(worker).submitWork(t3, ethers.ZeroHash);
  const passed68 = await attest(t3, worker.address, ethers.ZeroHash, 68);
  row("verdict 68 recorded, passed =", String(passed68));
  const workerBefore = await ethers.provider.getBalance(worker.address);
  let blocked = "NO";
  try {
    await escrow.connect(client).completeTask(t3, await approval(t3));
  } catch (e) {
    blocked = e.message.includes("NoPassingVerdict") ? "yes (NoPassingVerdict)" : `yes (${e.shortMessage || "reverted"})`;
  }
  row("release blocked?", blocked);
  row("worker balance delta (wei)", ((await ethers.provider.getBalance(worker.address)) - workerBefore).toString());
  row("escrow totalEscrowed after attempt", (await escrow.totalEscrowed()).toString());

  const passed72 = await attest(t3, worker.address, ethers.ZeroHash, 72, 2n);
  row("verdict 72 recorded, passed =", String(passed72));
  const workerBefore2 = await ethers.provider.getBalance(worker.address);
  await escrow.connect(client).completeTask(t3, await approval(t3));
  row("worker payout on a passing verdict (wei)", ((await ethers.provider.getBalance(worker.address)) - workerBefore2).toString());
  row("escrow totalEscrowed after release", (await escrow.totalEscrowed()).toString());

  // ── 3. dispute settlement ────────────────────────────────────
  console.log("\n3. DISPUTE — where does the money end up?");
  const AMOUNT = ethers.parseEther("1");
  const DISPUTE_STAKE = ethers.parseEther("0.001");
  const t4 = await newTask(AMOUNT);
  await escrow.connect(worker).submitWork(t4, ethers.ZeroHash);
  await escrow.connect(client).disputeTask(t4);
  await arbitration.connect(client).createDispute(t4, ethers.ZeroHash);
  await arbitration.connect(client).stakeForDispute(1, { value: DISPUTE_STAKE });
  await arbitration.connect(worker).stakeForDispute(1, { value: DISPUTE_STAKE });

  const rulingMessage = ethers.solidityPackedKeccak256(
    ["uint256", "uint8", "uint16", "uint256", "address"],
    [1, 1, 0, chainId, await arbitration.getAddress()]
  );
  await arbitration.connect(arbiter).submitRuling(1, 1, 0, await arbiter.signMessage(ethers.getBytes(rulingMessage)));

  const clientBefore = await ethers.provider.getBalance(client.address);
  const workerBefore3 = await ethers.provider.getBalance(worker.address);
  await arbitration.connect(relayer).settleDispute(1);

  const task = await escrow.getTask(t4);
  row("client delta (escrow 1.0 + stake 0.001 + slash 0.0005)", (await ethers.provider.getBalance(client.address) - clientBefore).toString());
  row("worker delta (50% of its own stake back)", (await ethers.provider.getBalance(worker.address) - workerBefore3).toString());
  row("task status (8 = Settled)", task.status.toString());
  row("escrow totalEscrowed", (await escrow.totalEscrowed()).toString());
  row("escrow balance (wei)", (await ethers.provider.getBalance(escrowAddress)).toString());
  row("arbitration balance (wei, stakes must not stick)", (await ethers.provider.getBalance(await arbitration.getAddress())).toString());

  let secondSettle = "NO";
  try { await arbitration.connect(relayer).settleDispute(1); } catch { secondSettle = "yes (AlreadySettled)"; }
  row("second settlement blocked?", secondSettle);

  const escapeAttempts = [];
  for (const [label, fn] of [
    ["completeTask", () => escrow.connect(client).completeTask(t4, ethers.ZeroHash)],
    ["cancelTask", () => escrow.connect(client).cancelTask(t4)],
    ["refundExpiredTask", () => escrow.connect(client).refundExpiredTask(t4)],
    ["failTask", () => escrow.connect(deployer).failTask(t4, ethers.ZeroHash)],
  ]) {
    try { await fn(); escapeAttempts.push(`${label}:OPEN`); } catch { escapeAttempts.push(`${label}:closed`); }
  }
  row("post-settlement paths", escapeAttempts.join(" "));
  row("dispute stakes still owed", (await arbitration.getDispute(1)).clientStake.toString());

  // ── 4. the worker can release their own verified work ────────
  console.log("\n4. WORKER CLAIM — can a quiet client keep verified work unpaid?");
  const now4 = (await ethers.provider.getBlock("latest")).timestamp;
  const deadline4 = now4 + 2 * HOUR + 120;
  const amount4 = ethers.parseEther("0.25");
  await escrow.connect(client).createTask(worker.address, amount4, deadline4, ethers.ZeroHash, { value: amount4 });
  const t5 = await escrow.taskCount();
  await escrow.connect(worker).submitWork(t5, ethers.ZeroHash);
  await attest(t5, worker.address, ethers.ZeroHash, 100);
  row("passing verdict at 100/100, client silent", "yes");

  let earlyClaim = "NO";
  try { await escrow.connect(worker).claimVerifiedTask(t5); } catch { earlyClaim = "yes (DeadlineNotPassed)"; }
  row("claim before the deadline blocked?", earlyClaim);

  await ethers.provider.send("evm_setNextBlockTimestamp", [deadline4 + 1]);
  const wb4 = await ethers.provider.getBalance(worker.address);
  const claimTx = await escrow.connect(worker).claimVerifiedTask(t5);
  const claimReceipt = await claimTx.wait();
  const gas4 = claimReceipt.gasUsed * claimReceipt.gasPrice;
  row("worker payout net of gas (wei)", ((await ethers.provider.getBalance(worker.address)) + gas4 - wb4).toString());
  row("task status (5 = Completed)", (await escrow.getTask(t5)).status.toString());
  row("escrow totalEscrowed", (await escrow.totalEscrowed()).toString());

  let secondClaim = "NO";
  try { await escrow.connect(worker).claimVerifiedTask(t5); } catch { secondClaim = "yes (NotSubmitted)"; }
  row("second claim blocked?", secondClaim);

  console.log("\ndone.");
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error(e); process.exit(1); });
