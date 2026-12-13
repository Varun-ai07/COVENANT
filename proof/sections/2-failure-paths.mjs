/**
 * Section 2 — failure paths. Each one asserts what the product promises, so a
 * broken path fails the run instead of being recorded as "current behaviour".
 */
import { ethers } from "ethers";
import { runSection, check, pass, fail, observe } from "../lib/checks.mjs";
import {
  contracts, wallets, register, taskRecord, STATUS, eth, chainId,
} from "../lib/seed.mjs";

const JUNK = "https://github.com/octocat/Hello-World";
const GOOD = "https://github.com/Varun-ai07/COVENANT";

async function reverts(promise) {
  try {
    const tx = await promise;
    await tx.wait();
    return { reverted: false };
  } catch (e) {
    return { reverted: true, error: (e.shortMessage || e.reason || e.message || "").slice(0, 200) };
  }
}

await runSection("2. failure paths", async () => {
  const { p, identity, escrow, arbitration } = contracts();
  const { deployer, client, worker } = wallets();
  const escrowAddress = await escrow.getAddress();
  const arbitrationAddress = await arbitration.getAddress();
  const chain = await chainId();
  const STAKE = ethers.parseEther("0.01");

  await register(client);
  await register(worker);

  const newTask = async (amountEth) => {
    const amount = ethers.parseEther(amountEth);
    const deadline = Number((await p.getBlock("latest")).timestamp) + 4200;
    const tx = await escrow
      .connect(client)
      .createTask(worker.address, amount, deadline, ethers.id("t"), { value: amount });
    await tx.wait();
    return { id: await escrow.taskCount(), amount };
  };

  // ── A. a deliverable that should score below the gate ──────────
  const { verifyProject } = await import("../../mcp/dist/lib/verify.js");
  const junk = await verifyProject(JUNK, "A working agent-task escrow protocol", "standard");
  const good = await verifyProject(GOOD, "A working agent-task escrow protocol", "standard");
  observe(`verifier: junk repo ${junk.score}/100 "${junk.verdict}", protocol repo ${good.score}/100 "${good.verdict}"`);

  check(
    "the verifier rejects a repository with no code",
    junk.verdict !== "pass",
    'verdict "fail" or "partial" for a README-only repo',
    `score ${junk.score}, verdict "${junk.verdict}"`
  );
  check(
    "the verifier separates junk from real work",
    junk.score < 70 && good.score - junk.score >= 15,
    "junk below the 70 gate and at least 15 points below a real project",
    `junk ${junk.score}, protocol repo ${good.score}, gap ${good.score - junk.score}`
  );

  const taskA = await newTask("0.3");
  await (await escrow.connect(worker).submitWork(taskA.id, ethers.id(JUNK))).wait();
  const stateA = await taskRecord(taskA.id);
  const escrowBeforeA = await p.getBalance(escrowAddress);
  const selfRelease = await reverts(
    (async () => {
      const m = ethers.solidityPackedKeccak256(["uint256", "uint256", "address"], [taskA.id, chain, escrowAddress]);
      const sig = await worker.signMessage(ethers.getBytes(m));
      return escrow.connect(worker).completeTask(taskA.id, sig);
    })()
  );
  check(
    "a worker cannot release its own payment",
    selfRelease.reverted,
    "completeTask reverts without the client's signature",
    selfRelease.reverted ? selfRelease.error : "no revert"
  );
  check(
    "escrow holds the money while the client withholds approval",
    stateA.status === 3 && escrowBeforeA === taskA.amount && (await escrow.totalEscrowed()) >= taskA.amount,
    "status 3 Submitted, escrow balance 0.3, totalEscrowed >= 0.3",
    `status ${stateA.status} ${STATUS[stateA.status]}, escrow ${eth(escrowBeforeA)}, totalEscrowed ${eth(await escrow.totalEscrowed())}`
  );

  // The chain itself has no score gate: the same junk deliverable pays out on
  // the client's signature alone.
  const taskA2 = await newTask("0.3");
  await (await escrow.connect(worker).submitWork(taskA2.id, ethers.id(JUNK))).wait();
  const m2 = ethers.solidityPackedKeccak256(["uint256", "uint256", "address"], [taskA2.id, chain, escrowAddress]);
  await (await escrow.connect(client).completeTask(taskA2.id, await client.signMessage(ethers.getBytes(m2)))).wait();
  observe(
    `escrow released a ${junk.score}/100 deliverable on the client's signature alone (task ${taskA2.id}, status ${STATUS[(await taskRecord(taskA2.id)).status]})`
  );

  // ── B. deadline refund ─────────────────────────────────────────
  const taskB = await newTask("0.2");
  const before = {
    client: await p.getBalance(client.address),
    escrow: await p.getBalance(escrowAddress),
    escrowed: await escrow.totalEscrowed(),
  };
  await p.send("evm_increaseTime", [4400]);
  await p.send("evm_mine", []);
  const lateSubmit = await reverts(escrow.connect(worker).submitWork(taskB.id, ethers.id("late")));
  check(
    "a worker cannot submit after the deadline",
    lateSubmit.reverted,
    "submitWork reverts (DeadlineExceeded)",
    lateSubmit.reverted ? lateSubmit.error : "no revert"
  );

  const refundTx = await escrow.connect(client).refundExpiredTask(taskB.id);
  const refundRc = await refundTx.wait();
  const refundGas = refundRc.gasUsed * ((await p.getTransaction(refundRc.hash))?.gasPrice ?? 0n);
  const after = {
    client: await p.getBalance(client.address),
    escrow: await p.getBalance(escrowAddress),
    escrowed: await escrow.totalEscrowed(),
  };
  const taskBAfter = await taskRecord(taskB.id);
  check(
    "the client gets the escrow back after the deadline",
    after.client - before.client + refundGas === taskB.amount,
    "+0.2 ETH to the client, gas excluded",
    `${ethers.formatEther(after.client - before.client + refundGas)} ETH, gas ${ethers.formatEther(refundGas)} ETH`
  );
  check(
    "the deadline refund releases the escrow accounting",
    taskBAfter.status === 7 &&
      before.escrow - after.escrow === taskB.amount &&
      before.escrowed - after.escrowed === taskB.amount,
    "status 7 Cancelled, escrow -0.2, totalEscrowed -0.2",
    `status ${taskBAfter.status} ${STATUS[taskBAfter.status]}, escrow -${eth(before.escrow - after.escrow)}, ` +
      `totalEscrowed -${eth(before.escrowed - after.escrowed)}`
  );

  // ── C. dispute through arbitration ─────────────────────────────
  const taskC = await newTask("0.4");
  await (await escrow.connect(worker).submitWork(taskC.id, ethers.id(GOOD))).wait();
  await (await escrow.connect(client).disputeTask(taskC.id)).wait();
  await (await arbitration.connect(client).createDispute(taskC.id, ethers.id("evidence"))).wait();
  const disputeId = await arbitration.disputeCount();

  const rulingMsg = ethers.solidityPackedKeccak256(
    ["uint256", "uint8", "uint8", "uint256", "address"],
    [disputeId, 1, 0, chain, arbitrationAddress]
  );
  await (
    await arbitration.connect(deployer).submitRuling(disputeId, 1, 0, await deployer.signMessage(ethers.getBytes(rulingMsg)))
  ).wait();

  const beforeC = {
    client: await p.getBalance(client.address),
    escrow: await p.getBalance(escrowAddress),
    escrowed: await escrow.totalEscrowed(),
    arbitration: await p.getBalance(arbitrationAddress),
  };
  observe(
    `arbitration contract holds ${eth(beforeC.arbitration)} when the ruling lands (no pool, no donation)`
  );
  const settleUnfunded = await reverts(arbitration.connect(client).settleDispute(disputeId));
  check(
    "settleDispute pays a winning party without extra funding",
    !settleUnfunded.reverted,
    "settleDispute succeeds from the escrowed task amount",
    settleUnfunded.reverted ? `reverted: ${settleUnfunded.error}` : "succeeded"
  );

  // Observe what happens when the pool is topped up by a third party.
  await (await deployer.sendTransaction({ to: arbitrationAddress, value: taskC.amount })).wait();
  const settleFunded = await reverts(arbitration.connect(client).settleDispute(disputeId));
  const afterC = {
    client: await p.getBalance(client.address),
    escrow: await p.getBalance(escrowAddress),
    escrowed: await escrow.totalEscrowed(),
    arbitration: await p.getBalance(arbitrationAddress),
  };
  const taskCAfter = await taskRecord(taskC.id);

  check(
    "the disputed task's escrow is debited by the award",
    beforeC.escrow - afterC.escrow === taskC.amount && beforeC.escrowed - afterC.escrowed === taskC.amount,
    "escrow -0.4 and totalEscrowed -0.4",
    `escrow ${eth(beforeC.escrow)} -> ${eth(afterC.escrow)}, totalEscrowed ${eth(beforeC.escrowed)} -> ${eth(afterC.escrowed)}`
  );
  check(
    "the disputed task reaches a terminal status",
    [5, 6, 7].includes(taskCAfter.status),
    "status Completed, Failed or Cancelled",
    `status ${taskCAfter.status} ${STATUS[taskCAfter.status]}`
  );
  check(
    "the client is not paid more than the award",
    afterC.client - beforeC.client <= taskC.amount,
    "client delta at most 0.4 ETH",
    `client delta ${ethers.formatEther(afterC.client - beforeC.client)} ETH, arbitration ` +
      `${eth(beforeC.arbitration)} -> ${eth(afterC.arbitration)}`
  );

  const exits = {
    completeTask: await reverts(
      (async () => {
        const m = ethers.solidityPackedKeccak256(["uint256", "uint256", "address"], [taskC.id, chain, escrowAddress]);
        return escrow.connect(client).completeTask(taskC.id, await client.signMessage(ethers.getBytes(m)));
      })()
    ),
    cancelTask: await reverts(escrow.connect(client).cancelTask(taskC.id)),
    refundExpiredTask: await reverts(escrow.connect(client).refundExpiredTask(taskC.id)),
    failTask: await reverts(escrow.connect(deployer).failTask(taskC.id, ethers.id("x"))),
  };
  const openPaths = Object.entries(exits).filter(([, r]) => !r.reverted).map(([k]) => k);
  check(
    "a settled dispute leaves a way to close the task and release the escrow",
    openPaths.length > 0,
    "at least one escrow exit path still works after the dispute",
    openPaths.length ? `open: ${openPaths.join(", ")}` : `all four revert: ${Object.keys(exits).join(", ")}`
  );
  observe(`settleDispute when the pool is funded: ${settleFunded.reverted ? "reverted: " + settleFunded.error : "succeeded"}`);

  // ── D. emergencyWithdraw must never touch escrowed funds ───────
  const escrowHeld = await p.getBalance(escrowAddress);
  const owed = await escrow.totalEscrowed();
  const takeOwed = await reverts(escrow.connect(deployer).emergencyWithdraw(deployer.address, 1n));
  check(
    "the owner cannot withdraw escrowed funds",
    takeOwed.reverted,
    "emergencyWithdraw(1 wei) reverts while escrow is owed",
    takeOwed.reverted ? takeOwed.error : "withdrew 1 wei of user funds"
  );
  await (await deployer.sendTransaction({ to: escrowAddress, value: ethers.parseEther("0.01") })).wait();
  const surplus = await reverts(escrow.connect(deployer).emergencyWithdraw(deployer.address, ethers.parseEther("0.01")));
  check(
    "the owner can still take a real surplus",
    !surplus.reverted && (await p.getBalance(escrowAddress)) === escrowHeld,
    "surplus withdrawal succeeds and leaves the escrowed balance untouched",
    surplus.reverted ? `reverted: ${surplus.error}` : `escrow still ${eth(await p.getBalance(escrowAddress))}`
  );

  const identityAddress = await identity.getAddress();
  const stakedBefore = (await identity.getAgent(client.address)).stake + (await identity.getAgent(worker.address)).stake;
  const identityBefore = await p.getBalance(identityAddress);
  const drain = await reverts(identity.connect(deployer).emergencyWithdraw(deployer.address, identityBefore / 10n));
  const identityAfter = await p.getBalance(identityAddress);
  check(
    "the owner cannot withdraw staked agent funds",
    drain.reverted || identityAfter >= stakedBefore,
    "stakes stay fully backed after an owner emergencyWithdraw",
    `${drain.reverted ? "reverted" : "withdrew " + eth(identityBefore - identityAfter)}; identity holds ` +
      `${eth(identityAfter)} against ${eth(stakedBefore)} of stakes`
  );
});
