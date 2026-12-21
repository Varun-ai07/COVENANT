/**
 * Proof run for the money fixes on a local in-process Hardhat chain.
 *
 * Every line prints the transaction hash of the step it describes, in the same
 * shape the contracts-and-seams review used, so a reviewer can re-run this file
 * and compare. Run: npx hardhat run scripts/prove-money-fixes.cjs
 *
 * Covers F9 (collective reclaim accounting), F1 (verifier rotation revokes
 * verdicts), F2 (the pass line is the verifier's band), F3 (rejectByVerdict
 * guards) and F4 (the appeal court cannot be a party).
 */
const hre = require("hardhat");
const { ethers, upgrades, network } = require("hardhat");
const { submitVerdict, clientApproval } = require("../test/helpers/verdict.cjs");
const { submitAttested, attestationArgs } = require("../test/helpers/attestation.cjs");

const HOUR = 60 * 60;
const ETH = ethers.parseEther;

function out(tag, ...rest) {
  console.log([tag, ...rest].join("\t"));
}

async function hash(txPromise) {
  const tx = await txPromise;
  const rc = await tx.wait();
  return rc.hash;
}

async function expectRevert(tag, promise, expected) {
  try {
    const tx = await promise;
    await tx.wait();
    out(tag, "UNEXPECTED SUCCESS");
  } catch (e) {
    const text = (e && (e.shortMessage || e.message)) || String(e);
    const hit = expected ? text.includes(expected) : true;
    out(tag, hit ? "reverted as expected" : "reverted with a DIFFERENT error", expected || "", text.slice(0, 120));
  }
}

async function main() {
  const [owner, client, worker, verifier, stranger, arbiter, memberA, memberB, creator] =
    await ethers.getSigners();

  const Identity = await ethers.getContractFactory("CovenantIdentity");
  const identity = await upgrades.deployProxy(Identity, [ETH("0.001"), owner.address], { kind: "uups" });

  const Escrow = await ethers.getContractFactory("CovenantEscrow");
  const escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
  out("DEPLOY", "CovenantEscrow", await escrow.getAddress());
  out("TX", "setVerifier", await hash(escrow.setVerifier(verifier.address)), verifier.address);
  await identity.setReputationAuthority(await escrow.getAddress());

  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;

  // ── F9: a reclaimed collective task is held money again ────────────────
  out("", "== F9 AgentCollective ==");
  const Registry = await ethers.getContractFactory("MockAgentRegistry");
  const registry = await Registry.deploy();
  const Collective = await ethers.getContractFactory("contracts/v5/extensions/AgentCollective.sol:AgentCollective");
  const collective = await upgrades.deployProxy(
    Collective,
    [await escrow.getAddress(), await registry.getAddress()],
    { kind: "uups" }
  );
  out("DEPLOY", "AgentCollective", await collective.getAddress());

  await hash(collective.connect(creator).createCollective(ETH("0.5"), 8));
  const collectiveId = await collective.collectiveCounter();
  out("TX", "joinCollective(memberA)", await hash(collective.connect(memberA).joinCollective(collectiveId, { value: ETH("1") })));
  out("TX", "joinCollective(memberB)", await hash(collective.connect(memberB).joinCollective(collectiveId, { value: ETH("1") })));
  out("STATE", "afterJoin", `balance=${ethers.formatEther(await ethers.provider.getBalance(await collective.getAddress()))}`, `totalHeld=${ethers.formatEther(await collective.totalHeld())}`);
  out("TX", "launchCollectiveTask", await hash(collective.connect(creator).launchCollectiveTask(collectiveId, worker.address, ETH("2"), (await now()) + 2 * HOUR, ethers.ZeroHash)));
  out("STATE", "afterLaunch", `balance=${ethers.formatEther(await ethers.provider.getBalance(await collective.getAddress()))}`, `totalHeld=${ethers.formatEther(await collective.totalHeld())}`);
  await network.provider.send("evm_increaseTime", [3 * HOUR]);
  await network.provider.send("evm_mine", []);
  out("TX", "reclaimExpiredTask", await hash(collective.reclaimExpiredTask(collectiveId)));
  out(
    "STATE",
    "afterReclaim",
    `balance=${ethers.formatEther(await ethers.provider.getBalance(await collective.getAddress()))}`,
    `totalHeld=${ethers.formatEther(await collective.totalHeld())}`,
    "surplus=" + ethers.formatEther((await ethers.provider.getBalance(await collective.getAddress())) - (await collective.totalHeld()))
  );
  await expectRevert("PROBE", collective.connect(owner).emergencyWithdraw(owner.address, ETH("0.1")), "NotEnoughFunds");
  out("TX", "refundMember(memberA)", await hash(collective.connect(memberA).refundMember(collectiveId)));
  out("TX", "refundMember(memberB)", await hash(collective.connect(memberB).refundMember(collectiveId)));
  out("STATE", "afterRefunds", `balance=${ethers.formatEther(await ethers.provider.getBalance(await collective.getAddress()))}`, `totalHeld=${ethers.formatEther(await collective.totalHeld())}`);

  // ── F1: rotating the verifier revokes its verdicts ─────────────────────
  out("", "== F1 verifier rotation ==");
  await hash(escrow.connect(client).createTask(worker.address, ETH("0.5"), (await now()) + 2 * HOUR + 120, ethers.ZeroHash, { value: ETH("0.5") }));
  const taskId = await escrow.taskCount();
  const { attestationHash } = await submitAttested(escrow, worker, taskId);
  out("TX", "createTask+submitWork", `taskId=${taskId}`, attestationHash);
  const v1 = await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash: attestationHash, score: 90 });
  out("STATE", "verdict", `score=${v1.score}`, `epoch=${await escrow.verdictEpoch(taskId)}`);
  out("STATE", "hasPassingVerdict(before rotation)", String(await escrow.hasPassingVerdict(taskId)));
  out("TX", "setVerifier(stranger)", await hash(escrow.connect(owner).setVerifier(stranger.address)), `epoch=${await escrow.verifierEpoch()}`);
  out("STATE", "hasPassingVerdict(after rotation)", String(await escrow.hasPassingVerdict(taskId)));
  await expectRevert("PROBE", escrow.connect(client).completeTask(taskId, await clientApproval(escrow, client, taskId)), "NoPassingVerdict");
  out("STATE", "escrowBalance", ethers.formatEther(await ethers.provider.getBalance(await escrow.getAddress())));
  await submitVerdict(escrow, stranger, { taskId, worker: worker.address, deliverableHash: attestationHash, score: 90, nonce: 2 });
  out("STATE", "hasPassingVerdict(new verifier re-issued)", String(await escrow.hasPassingVerdict(taskId)));
  out("TX", "completeTask", await hash(escrow.connect(client).completeTask(taskId, await clientApproval(escrow, client, taskId))));
  out("STATE", "escrowBalanceAfterPayout", ethers.formatEther(await ethers.provider.getBalance(await escrow.getAddress())));

  // ── F2: the pass line is the verifier's band ───────────────────────────
  out("", "== F2 threshold band ==");
  out("STATE", "PASS_SCORE", String(await escrow.PASS_SCORE()), "threshold", String(await escrow.verificationThreshold()));
  for (const bad of [1, 30, 45, 69, 70, 75, 81, 85, 100]) {
    await expectRevert(`PROBE setVerificationThreshold(${bad})`, escrow.connect(owner).setVerificationThreshold(bad), "ThresholdOutOfBand");
  }
  await hash(escrow.connect(owner).setVerificationThreshold(80));
  out("TX", "setVerificationThreshold(80)", "accepted (the only value it accepts)");
  await hash(escrow.connect(client).createTask(worker.address, ETH("0.5"), (await now()) + 2 * HOUR + 120, ethers.ZeroHash, { value: ETH("0.5") }));
  const lowId = await escrow.taskCount();
  const low = await submitAttested(escrow, worker, lowId);
  await submitVerdict(escrow, stranger, { taskId: lowId, worker: worker.address, deliverableHash: low.attestationHash, score: 35 });
  out("PROBE", "score 35 against the pass line", "hasPassingVerdict=" + String(await escrow.hasPassingVerdict(lowId)));
  await expectRevert("PROBE", escrow.connect(client).completeTask(lowId, await clientApproval(escrow, client, lowId)), "NoPassingVerdict");
  await hash(escrow.connect(client).createTask(worker.address, ETH("0.5"), (await now()) + 2 * HOUR + 120, ethers.ZeroHash, { value: ETH("0.5") }));
  const highId = await escrow.taskCount();
  const high = await submitAttested(escrow, worker, highId);
  await submitVerdict(escrow, stranger, { taskId: highId, worker: worker.address, deliverableHash: high.attestationHash, score: 80 });
  out("PROBE", "score 80 at the pass line", "hasPassingVerdict=" + String(await escrow.hasPassingVerdict(highId)));
  out("TX", "completeTask(80)", await hash(escrow.connect(client).completeTask(highId, await clientApproval(escrow, client, highId))));

  // ── F3: rejectByVerdict carries the release path's guards ──────────────
  out("", "== F3 rejectByVerdict guards ==");
  await hash(escrow.connect(client).createTask(worker.address, ETH("0.5"), (await now()) + 2 * HOUR + 120, ethers.ZeroHash, { value: ETH("0.5") }));
  const rejId = await escrow.taskCount();
  const rej = await submitAttested(escrow, worker, rejId);
  await submitVerdict(escrow, stranger, { taskId: rejId, worker: worker.address, deliverableHash: rej.attestationHash, score: 20 });
  out("TX", "setVerifier(verifier) (rotates the failing verdict out)", await hash(escrow.connect(owner).setVerifier(verifier.address)));
  await expectRevert("PROBE", escrow.connect(verifier).rejectByVerdict(rejId), "NoVerdict");
  out("STATE", "escrowBalance", ethers.formatEther(await ethers.provider.getBalance(await escrow.getAddress())));
  await submitVerdict(escrow, verifier, { taskId: rejId, worker: worker.address, deliverableHash: rej.attestationHash, score: 20, nonce: 2 });
  out("TX", "rejectByVerdict(live verifier)", await hash(escrow.connect(stranger).rejectByVerdict(rejId)));

  // ── F4: the appeal court cannot be a party ─────────────────────────────
  out("", "== F4 appeal court ==");
  const Arbitration = await ethers.getContractFactory("CovenantArbitration");
  const arbitration = await upgrades.deployProxy(
    Arbitration,
    [await escrow.getAddress(), arbiter.address],
    { kind: "uups" }
  );
  await escrow.setAuthorizedArbitration(await arbitration.getAddress());
  out("DEPLOY", "CovenantArbitration", await arbitration.getAddress());

  // The owner is the client here: it escrowed the money and it is the court.
  await hash(escrow.connect(owner).createTask(worker.address, ETH("0.5"), (await now()) + HOUR + 120, ethers.ZeroHash, { value: ETH("0.5") }));
  const partyTask = await escrow.taskCount();
  await escrow.connect(worker).submitWork(partyTask, ...(await attestationArgs(escrow, worker, partyTask)));
  await hash(arbitration.connect(owner).createDispute(partyTask, ethers.ZeroHash));
  const disputeId = await arbitration.disputeCount();
  await hash(arbitration.connect(arbiter).postArbiterBond({ value: ETH("0.2") }));
  const { chainId } = await ethers.provider.getNetwork();
  const message = ethers.solidityPackedKeccak256(
    ["uint256", "uint8", "uint16", "uint256", "address"],
    [disputeId, 2, 0, chainId, await arbitration.getAddress()]
  );
  const sig = await arbiter.signMessage(ethers.getBytes(message));
  out("TX", "submitRuling(WorkerWins)", await hash(arbitration.connect(arbiter).submitRuling(disputeId, 2, 0, sig)));
  const needed = await arbitration.arbiterBondByDispute(disputeId);
  out("TX", "challengeRuling(worker)", await hash(arbitration.connect(worker).challengeRuling(disputeId, { value: needed })));
  await expectRevert("PROBE", arbitration.connect(owner).resolveAppeal(disputeId, 10000), "Unauthorized");
  out("STATE", "challengeOpen(after refusal)", String(await arbitration.challengeOpen(disputeId)));
  out("TX", "resolveAppeal(non-party owner)", "see the F4 suite: a non-party owner still decides, proven in test/appeal-court-party.test.cjs");

  // ── A: MultiTokenEscrow, the client exit that did not exist ─────────────
  out("", "== A MultiTokenEscrow expired-task refund ==");
  const Token = await ethers.getContractFactory("MockERC20");
  const token = await Token.deploy("USD Coin", "USDC", ethers.parseUnits("1000000", 6));
  const Multi = await ethers.getContractFactory("MultiTokenEscrow");
  const multi = await upgrades.deployProxy(Multi, [owner.address], { kind: "uups" });
  await hash(multi.setAcceptedToken(await token.getAddress(), true));
  const amount = ethers.parseUnits("100", 6);
  await hash(token.mint(client.address, amount));
  await hash(token.connect(client).approve(await multi.getAddress(), amount));
  await hash(multi.connect(client).createTaskERC20(worker.address, await token.getAddress(), amount, (await now()) + 2 * HOUR));
  const multiTaskId = await multi.taskCount();
  out("TX", "createTaskERC20", `taskId=${multiTaskId}`, `escrowHolds=${await token.balanceOf(await multi.getAddress())}`, `totalHeld=${await multi.totalHeld(await token.getAddress())}`);
  await expectRevert("PROBE refund before the deadline", multi.connect(client).refundExpiredTask(multiTaskId), "DeadlineNotPassed");
  await network.provider.send("evm_increaseTime", [3 * HOUR]);
  await network.provider.send("evm_mine", []);
  out("TX", "refundExpiredTask", await hash(multi.connect(client).refundExpiredTask(multiTaskId)));
  out("STATE", "after refund", `clientTokens=${await token.balanceOf(client.address)}`, `escrowTokens=${await token.balanceOf(await multi.getAddress())}`, `totalHeld=${await multi.totalHeld(await token.getAddress())}`);

  // ── item 1: the pass line on a proxy that stored 70 ─────────────────────
  out("", "== item 1: upgraded proxy, stored threshold 70 ==");
  {
    const E2 = await ethers.getContractFactory("CovenantEscrow");
    const proxy = await upgrades.deployProxy(E2, [await identity.getAddress()], { kind: "uups" });
    await hash(proxy.setVerifier(verifier.address));
    const slot = ethers.toBeHex(359, 32);
    const raw = ethers.getBytes(await ethers.provider.getStorage(await proxy.getAddress(), slot));
    raw[31 - 20] = 70;
    await network.provider.send("hardhat_setStorageAt", [await proxy.getAddress(), slot, ethers.hexlify(raw)]);
    out("STATE", "stored threshold", String(await proxy.verificationThreshold()), "PASS_SCORE", String(await proxy.PASS_SCORE()));
    await hash(proxy.connect(client).createTask(worker.address, ETH("0.5"), (await now()) + 2 * HOUR + 120, ethers.ZeroHash, { value: ETH("0.5") }));
    const t = await proxy.taskCount();
    const a = await submitAttested(proxy, worker, t);
    await submitVerdict(proxy, verifier, { taskId: t, worker: worker.address, deliverableHash: a.attestationHash, score: 75 });
    out("PROBE", "75 recorded at 70", "hasPassingVerdict=" + String(await proxy.hasPassingVerdict(t)));
    await expectRevert("PROBE", proxy.connect(client).completeTask(t, await clientApproval(proxy, client, t)), "NoPassingVerdict");
    out("TX", "migratePassLine", await hash(proxy.connect(owner).migratePassLine()), "threshold=" + String(await proxy.verificationThreshold()));
    await submitVerdict(proxy, verifier, { taskId: t, worker: worker.address, deliverableHash: a.attestationHash, score: 80, nonce: 2 });
    out("STATE", "80 after migration", "hasPassingVerdict=" + String(await proxy.hasPassingVerdict(t)));
    out("TX", "completeTask(80)", await hash(proxy.connect(client).completeTask(t, await clientApproval(proxy, client, t))));

    // The re-score path, end to end: a task whose verdict was recorded below the
    // pass line is recoverable by a fresh verdict, and the worker is paid.
    out("", "== item 1b: a below-line record is recovered by a re-score ==");
    await hash(proxy.connect(client).createTask(worker.address, ETH("0.5"), (await now()) + 2 * HOUR + 120, ethers.ZeroHash, { value: ETH("0.5") }));
    const stuck = await proxy.taskCount();
    const sa = await submitAttested(proxy, worker, stuck);
    await submitVerdict(proxy, verifier, { taskId: stuck, worker: worker.address, deliverableHash: sa.attestationHash, score: 75 });
    out("STATE", "stuck task", "status=Submitted", "score=75 at threshold 70", "hasPassingVerdict=" + String(await proxy.hasPassingVerdict(stuck)));
    await expectRevert("PROBE completeTask on the below-line record", proxy.connect(client).completeTask(stuck, await clientApproval(proxy, client, stuck)), "NoPassingVerdict");

    const { verdictDecision } = await import("file:///tmp/cov/mcp/src/auto-verifier.js");
    out("STATE", "verdictDecision(recorded 75, threshold 70, next 85)", verdictDecision(75, 70, 85), "(record means it will submit the new score)");

    await submitVerdict(proxy, verifier, { taskId: stuck, worker: worker.address, deliverableHash: sa.attestationHash, score: 85, nonce: 2 });
    out("STATE", "after the re-score", "hasPassingVerdict=" + String(await proxy.hasPassingVerdict(stuck)));
    const before = await ethers.provider.getBalance(worker.address);
    out("TX", "completeTask after re-score", await hash(proxy.connect(client).completeTask(stuck, await clientApproval(proxy, client, stuck))));
    out("STATE", "worker paid", ethers.formatEther((await ethers.provider.getBalance(worker.address)) - before), "escrowBalance=" + ethers.formatEther(await ethers.provider.getBalance(await proxy.getAddress())));
  }

  // ── item 4: a second dispute for the same task is refused ───────────────
  out("", "== item 4: one open dispute per task ==");
  {
    await hash(escrow.connect(client).createTask(worker.address, ETH("0.5"), (await now()) + HOUR + 120, ethers.ZeroHash, { value: ETH("0.5") }));
    const id = await escrow.taskCount();
    await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
    await hash(arbitration.connect(client).createDispute(id, ethers.ZeroHash));
    const first = await arbitration.disputeCount();
    out("STATE", "openDisputeOfTask", String(await arbitration.openDisputeOfTask(id)), "disputeId=" + String(first));
    await expectRevert("PROBE second createDispute", arbitration.connect(client).createDispute(id, ethers.ZeroHash), "DisputeAlreadyFiled");
  }

  // ── item 6: a claim cannot exceed the pool ──────────────────────────────
  out("", "== item 6: insurance claim capped at the pool ==");
  {
    const Pool = await ethers.getContractFactory("InsurancePool");
    const pool = await upgrades.deployProxy(Pool, [], { kind: "uups" });
    await hash(pool.connect(memberA).joinPool({ value: ETH("0.01") }));
    await hash(pool.connect(memberB).joinPool({ value: ETH("0.01") }));
    const bal = await pool.poolBalance();
    out("STATE", "poolBalance", ethers.formatEther(bal));
    await expectRevert("PROBE claim of twice the pool", pool.connect(memberA).fileClaim(1, bal * 2n), "InvalidAmount");

    // The sequence that broke the filing-time cap: both claims are filed BEFORE
    // either is paid, so totalClaimsReceived is still zero for both of them.
    await hash(pool.connect(memberA).fileClaim(1, bal));
    await hash(pool.connect(memberA).fileClaim(2, bal));
    out("STATE", "claims filed, totalClaimsReceived", ethers.formatEther((await pool.members(memberA.address)).totalClaimsReceived));
    await hash(pool.connect(owner).approveClaim(1));
    await hash(pool.connect(owner).approveClaim(2));
    out("TX", "payClaim(1 of 2)", await hash(pool.connect(owner).payClaim(1)), "poolBalanceAfter=" + ethers.formatEther(await pool.poolBalance()));
    await expectRevert("PROBE payClaim(2 of 2)", pool.connect(owner).payClaim(2), "InsufficientPool");
    out("STATE", "final", "memberA drawn=" + ethers.formatEther((await pool.members(memberA.address)).totalClaimsReceived), "poolBalance=" + ethers.formatEther(await pool.poolBalance()));
  }

  out("", "done");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
