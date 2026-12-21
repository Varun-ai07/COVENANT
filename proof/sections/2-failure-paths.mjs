/**
 * Section 2 — failure paths. Each one asserts what the product promises, so a
 * broken path fails the run instead of being recorded as "current behaviour".
 *
 * V5.1: the escrow releases only on a verifier verdict at or above the threshold,
 * and a dispute settles through escrow.settleDisputedTask() (status 8 Settled).
 */
import { ethers } from "ethers";
import { runSection, check, pass, fail, observe } from "../lib/checks.mjs";
import {
  contracts, wallets, register, createTask, submit, complete, taskRecord, submitVerdict, STATUS, eth, chainId,
} from "../lib/seed.mjs";
import { attestationArgs } from "../lib/attestation.mjs";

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
    return { id: await escrow.taskCount(), amount, deadline };
  };
  const clientSig = async (taskId) => {
    const m = ethers.solidityPackedKeccak256(["uint256", "uint256", "address"], [taskId, chain, escrowAddress]);
    return client.signMessage(ethers.getBytes(m));
  };

  // ── A. a deliverable that scores below the gate ────────────────
  const { verifyProject } = await import("../../mcp/dist/lib/verify.js");
  const junk = await verifyProject(JUNK, "A working agent-task escrow protocol", "standard");
  observe(`verifier: junk repo ${junk.score}/100 "${junk.verdict}" (cloned from ${JUNK})`);

  check(
    "the verifier does not pass a repository with no code",
    junk.verdict !== "pass",
    'verdict "fail" or "partial" for a README-only repo',
    `score ${junk.score}, verdict "${junk.verdict}"`
  );
  check(
    "a repository with no code stays below the release threshold",
    junk.score < 70,
    "score below 70",
    `score ${junk.score}`
  );

  const taskA = await newTask("0.3");
  await (await escrow.connect(worker).submitWork(taskA.id, ...(await attestationArgs(escrow, worker, taskA.id)))).wait();
  const verdictA = await submitVerdict(deployer, {
    taskId: taskA.id,
    worker: worker.address,
    deliverableHash: (await taskRecord(taskA.id)).metaHash,
    score: junk.score,
  });
  observe(`verdict for task ${taskA.id}: score ${verdictA.score}, nonce ${verdictA.nonce}`);

  check(
    "a below-threshold verdict does not count as passing",
    (await escrow.hasPassingVerdict(taskA.id)) === false,
    "hasPassingVerdict false",
    `hasPassingVerdict ${await escrow.hasPassingVerdict(taskA.id)} for a ${junk.score}/100 verdict`
  );

  const selfRelease = await reverts(escrow.connect(worker).completeTask(taskA.id, await clientSig(taskA.id)));
  const escrowBeforeA = await p.getBalance(escrowAddress);
  const stateA = await taskRecord(taskA.id);
  check(
    "the escrow will not release a below-threshold deliverable",
    selfRelease.reverted,
    "completeTask reverts (NoPassingVerdict) even with a valid client signature",
    selfRelease.reverted ? selfRelease.error : "released a failing deliverable"
  );
  check(
    "escrow holds the money after a refused release",
    stateA.status === 3 && escrowBeforeA === taskA.amount && (await escrow.totalEscrowed()) >= taskA.amount,
    "status 3 Submitted, escrow balance 0.3, totalEscrowed >= 0.3",
    `status ${stateA.status} ${STATUS[stateA.status]}, escrow ${eth(escrowBeforeA)}, totalEscrowed ${eth(await escrow.totalEscrowed())}`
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
  const lateArgs = await attestationArgs(escrow, worker, taskB.id, { issuedAt: taskB.deadline + 1 });
  const lateSubmit = await reverts(escrow.connect(worker).submitWork(taskB.id, ...lateArgs));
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
  await (await escrow.connect(worker).submitWork(taskC.id, ...(await attestationArgs(escrow, worker, taskC.id)))).wait();
  await (await escrow.connect(client).disputeTask(taskC.id)).wait();
  await (await arbitration.connect(client).createDispute(taskC.id, ethers.id("evidence"))).wait();
  const disputeId = await arbitration.disputeCount();
  await (await arbitration.connect(client).stakeForDispute(disputeId, { value: ethers.parseEther("0.001") })).wait();

  // The bonded arbiter cannot rule until it has a bond posted: a ruling is a
  // proposal the arbiter pays for, not a payout. The proof posts the bond the
  // contract asks for rather than assuming the old unbonded path.
  const amount = (await escrow.getTask(taskC.id)).amount;
  const bps = await arbitration.arbiterBondBps();
  const floor = await arbitration.DEFAULT_MIN_ARBITER_BOND();
  const proportional = (amount * bps) / 10000n;
  const bond = proportional > floor ? proportional : floor;
  await (await arbitration.connect(deployer).postArbiterBond({ value: bond })).wait();

  // V5.1 packs splitBps as uint16 so the arbiter can rule any 0-10000 split.
  const rulingMsg = ethers.solidityPackedKeccak256(
    ["uint256", "uint8", "uint16", "uint256", "address"],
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
  observe(`arbitration contract holds ${eth(beforeC.arbitration)} when the ruling lands (the client's stake only)`);

  // A ruling is a proposal, not a payout: settlement waits out the ruling delay,
  // and that window is what gives the arbiter's bond something to lose.
  const early = await reverts(arbitration.connect(client).settleDispute(disputeId));
  check(
    "settleDispute refuses before the ruling delay has passed",
    early.reverted,
    "reverts RulingDelayNotPassed",
    early.reverted ? early.error : "succeeded before the delay"
  );
  await p.send("evm_increaseTime", [Number(await arbitration.rulingDelay()) + 60]);
  await p.send("evm_mine", []);
  const settle = await reverts(arbitration.connect(client).settleDispute(disputeId));
  const afterC = {
    client: await p.getBalance(client.address),
    escrow: await p.getBalance(escrowAddress),
    escrowed: await escrow.totalEscrowed(),
    arbitration: await p.getBalance(arbitrationAddress),
  };
  const taskCAfter = await taskRecord(taskC.id);

  check(
    "settleDispute settles a dispute without outside funding",
    !settle.reverted,
    "settleDispute succeeds with only the dispute stakes in the arbitration contract",
    settle.reverted ? `reverted: ${settle.error}` : "succeeded"
  );
  check(
    "the disputed task's escrow is debited by the award",
    beforeC.escrow - afterC.escrow === taskC.amount && beforeC.escrowed - afterC.escrowed === taskC.amount,
    "escrow -0.4 and totalEscrowed -0.4",
    `escrow ${eth(beforeC.escrow)} -> ${eth(afterC.escrow)}, totalEscrowed ${eth(beforeC.escrowed)} -> ${eth(afterC.escrowed)}`
  );
  check(
    "the disputed task reaches the Settled status",
    taskCAfter.status === 8,
    "status 8 Settled",
    `status ${taskCAfter.status} ${STATUS[taskCAfter.status]}`
  );
  // The stakes go home; the arbiter's own bond stays in the contract until the
  // arbiter withdraws it, so what is left is exactly that bond.
  const bondStillHeld = await arbitration.arbiterBond();
  const committed = await arbitration.committedBonds();
  check(
    "dispute stakes go back to their owners",
    afterC.arbitration === bondStillHeld && committed === 0n,
    "arbitration holds only the arbiter's withdrawable bond, nothing committed",
    `${eth(beforeC.arbitration)} -> ${eth(afterC.arbitration)} (bond ${eth(bondStillHeld)}, committed ${eth(committed)})`
  );
  check(
    "the winning client is paid from the escrow",
    afterC.client - beforeC.client > ethers.parseEther("0.39"),
    "client up by about the 0.4 ETH award (minus its own gas)",
    `client delta ${ethers.formatEther(afterC.client - beforeC.client)} ETH`
  );
  check(
    "no funds are stranded in the escrow after a dispute",
    afterC.escrow === afterC.escrowed && afterC.escrowed === taskA.amount,
    "escrow balance equals totalEscrowed and holds only the still-open task",
    `escrow ${eth(afterC.escrow)}, totalEscrowed ${eth(afterC.escrowed)} (open task A holds ${eth(taskA.amount)})`
  );

  const exits = {
    completeTask: await reverts(escrow.connect(client).completeTask(taskC.id, await clientSig(taskC.id))),
    cancelTask: await reverts(escrow.connect(client).cancelTask(taskC.id)),
    refundExpiredTask: await reverts(escrow.connect(client).refundExpiredTask(taskC.id)),
    failTask: await reverts(escrow.connect(deployer).failTask(taskC.id, ethers.id("x"))),
  };
  const openPaths = Object.entries(exits).filter(([, r]) => !r.reverted).map(([k]) => k);
  check(
    "a settled task cannot be paid or refunded a second time",
    openPaths.length === 0,
    "all four escrow exit paths revert on a Settled task",
    openPaths.length ? `still open: ${openPaths.join(", ")}` : "all four revert"
  );

  // ── D. emergencyWithdraw must never touch escrowed funds ───────
  const escrowHeld = await p.getBalance(escrowAddress);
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

  // ── E. a verdict below the pass line does not release, a re-score does ─
  // The pass line is absolute: a score recorded below 80 releases nothing, even
  // when the bar it was recorded against was 70. This section used to assert the
  // opposite - that a verdict keeps the threshold it was accepted under and a 70
  // recorded at 70 still releases after the bar rises to 80 - which is the hole the
  // pass line closes: an owner could set the bar to 30 and a 35 the verifier calls a
  // failure would pay out. The way out of a below-line record is a fresh verdict,
  // which replaces it because a below-line verdict is never final.
  const taskE = await newTask("0.1");
  await (await escrow.connect(worker).submitWork(taskE.id, ...(await attestationArgs(escrow, worker, taskE.id)))).wait();
  await submitVerdict(deployer, {
    taskId: taskE.id,
    worker: worker.address,
    deliverableHash: (await taskRecord(taskE.id)).metaHash,
    score: 70,
  });
  const passingAt70 = await escrow.hasPassingVerdict(taskE.id);
  const eBefore = await p.getBalance(worker.address);
  const eComplete = await reverts(escrow.connect(client).completeTask(taskE.id, await clientSig(taskE.id)));
  const eAfter = await p.getBalance(worker.address);
  const taskEStuck = await taskRecord(taskE.id);
  check(
    "a verdict below the pass line does not release, even at the bar it was recorded against",
    !passingAt70 && eComplete.reverted && taskEStuck.status === 3 && eAfter === eBefore,
    "hasPassingVerdict false, completeTask reverts NoPassingVerdict, status 3 Submitted, worker paid nothing",
    `passing ${passingAt70}, complete ${eComplete.reverted ? "reverted: " + eComplete.error : "succeeded"}, ` +
      `status ${STATUS[taskEStuck.status]}, worker +${eth(eAfter - eBefore)}`
  );

  // The recovery path: the verifier re-scores and the task is paid.
  await submitVerdict(deployer, {
    taskId: taskE.id,
    worker: worker.address,
    deliverableHash: (await taskRecord(taskE.id)).metaHash,
    score: 85,
    nonce: 2,
  });
  const passingAfterRescore = await escrow.hasPassingVerdict(taskE.id);
  const rBefore = await p.getBalance(worker.address);
  const eComplete2 = await reverts(escrow.connect(client).completeTask(taskE.id, await clientSig(taskE.id)));
  const rAfter = await p.getBalance(worker.address);
  const taskEDone = await taskRecord(taskE.id);
  check(
    "a re-score at the pass line releases the same task and pays the worker",
    passingAfterRescore && !eComplete2.reverted && taskEDone.status === 5 && rAfter - rBefore > ethers.parseEther("0.09"),
    "hasPassingVerdict true, completeTask succeeds, status 5 Completed, worker +0.1 ETH",
    `passing ${passingAfterRescore}, complete ${eComplete2.reverted ? "reverted: " + eComplete2.error : "succeeded"}, ` +
      `status ${STATUS[taskEDone.status]}, worker +${eth(rAfter - rBefore)}`
  );

  // ── F. a verified worker can claim the escrow after the deadline ─
  const taskF = await newTask("0.15");
  await (await escrow.connect(worker).submitWork(taskF.id, ...(await attestationArgs(escrow, worker, taskF.id)))).wait();
  await submitVerdict(deployer, {
    taskId: taskF.id,
    worker: worker.address,
    deliverableHash: (await taskRecord(taskF.id)).metaHash,
    score: 90,
  });
  await p.send("evm_increaseTime", [4400]);
  await p.send("evm_mine", []);
  const fBefore = await p.getBalance(worker.address);
  const claim = await reverts(escrow.connect(worker).claimVerifiedTask(taskF.id));
  const fAfter = await p.getBalance(worker.address);
  const taskFAfter = await taskRecord(taskF.id);
  const secondClaim = await reverts(escrow.connect(worker).claimVerifiedTask(taskF.id));
  check(
    "a verified worker can release the escrow after the deadline",
    !claim.reverted && taskFAfter.status === 5 && fAfter - fBefore > ethers.parseEther("0.14"),
    "claimVerifiedTask pays the worker 0.15 ETH and sets status 5 Completed",
    claim.reverted
      ? `reverted: ${claim.error}`
      : `status ${STATUS[taskFAfter.status]}, worker +${eth(fAfter - fBefore)}`
  );
  check(
    "the worker claim is single-shot",
    secondClaim.reverted,
    "a second claimVerifiedTask reverts",
    secondClaim.reverted ? secondClaim.error : "paid twice"
  );

  // ── G. a worker-less task cannot take ETH at creation ──────────
  // createTask with no worker used to accept value, which both charged the
  // client and locked the ETH with no worker to pay. It is now a two-step
  // create (no value) then fundTask.
  const ZERO = "0x0000000000000000000000000000000000000000";
  const amountG = ethers.parseEther("0.1");
  const deadlineG = Number((await p.getBlock("latest")).timestamp) + 4200;
  const escrowBeforeG = await p.getBalance(escrowAddress);
  const escrowedBeforeG = await escrow.totalEscrowed();
  const openWithValue = await reverts(
    escrow.connect(client).createTask(ZERO, amountG, deadlineG, ethers.id("open-task"), { value: amountG })
  );
  const escrowAfterG = await p.getBalance(escrowAddress);
  check(
    "a worker-less create with value is refused and takes nothing",
    openWithValue.reverted && escrowAfterG === escrowBeforeG,
    "createTask reverts (Overpayment) and the escrow balance is unchanged",
    `${openWithValue.reverted ? openWithValue.error : "accepted the value"}; escrow ${eth(escrowBeforeG)} -> ${eth(escrowAfterG)}`
  );

  const openCreate = await escrow.connect(client).createTask(ZERO, amountG, deadlineG, ethers.id("open-task"));
  await openCreate.wait();
  const openId = await escrow.taskCount();
  const openTask = await taskRecord(openId);
  const funded = await escrow.connect(client).fundTask(openId, { value: amountG });
  await funded.wait();
  const fundedTask = await taskRecord(openId);
  check(
    "fundTask then funds a worker-less task exactly once",
    openTask.status === 1 &&
      fundedTask.status === 2 &&
      escrowAfterG - escrowBeforeG === 0n &&
      (await p.getBalance(escrowAddress)) === escrowBeforeG + amountG &&
      (await escrow.totalEscrowed()) === escrowedBeforeG + amountG,
    "status 1 Created with no ETH taken, then status 2 Funded with +0.1 ETH escrowed once",
    `created ${STATUS[openTask.status]}, funded ${STATUS[fundedTask.status]}, escrow ` +
      `${eth(await p.getBalance(escrowAddress))}, totalEscrowed ${eth(await escrow.totalEscrowed())}`
  );

  // ── H. self-dealing must not farm reputation ──────────────────
  const repBeforeSelf = Number((await identity.getAgent(client.address)).reputation);
  const selfTask = await createTask({ client, worker: client, amountEth: "0.1", meta: "self-deal" });
  await submit({ worker: client, taskId: selfTask.id, deliverable: "self-deal" });
  await complete({ client, taskId: selfTask.id, verifier: deployer, score: 90 });
  const repAfterSelf = Number((await identity.getAgent(client.address)).reputation);
  const selfAfter = await taskRecord(selfTask.id);
  check(
    "a self-dealing completion leaves reputation untouched",
    selfAfter.status === 5 && repAfterSelf === repBeforeSelf,
    "status 5 Completed and reputation unchanged",
    `status ${STATUS[selfAfter.status]}, reputation ${repBeforeSelf} -> ${repAfterSelf}`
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
