const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { signVerdict, submitVerdict, clientApproval, VERDICT_TYPES, verdictDomain } = require("./helpers/verdict.cjs");
const { attestationArgs, hashStruct } = require("./helpers/attestation.cjs");

/**
 * Fix 2 — the score must gate the money.
 *
 * Before fix/thesis the 70-point bar was a client convention: nothing on chain read
 * a score, so a client could sign for a 68/100 repo and escrow paid out. Now
 * completeTask() reverts unless the escrow holds a verifier-signed verdict at or
 * above the threshold, and the verdict is bound to this chain, this escrow, this
 * task, this worker and this exact deliverable by an EIP-712 digest with a nonce.
 */
describe("Thesis fix 2 — escrow releases only on a passing verdict", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");

  let identity, escrow;
  let owner, client, worker, verifier, stranger;

  beforeEach(async function () {
    [owner, client, worker, verifier, stranger] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
    await escrow.setVerifier(verifier.address);
  });

  async function submittedTask(deliverableHash = ethers.keccak256(ethers.toUtf8Bytes("deliverable"))) {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, deliverableHash, { value: AMOUNT });
    await escrow.connect(worker).submitWork(1, ...(await attestationArgs(escrow, worker, 1)));
    // The submission replaces the create-time hash with the attestation's, and that
    // is the value a verdict has to name.
    return { taskId: 1n, deliverableHash: (await escrow.getTask(1)).metaHash };
  }

  it("refuses to release a task that has no verdict at all", async function () {
    const { taskId } = await submittedTask();
    const sig = await clientApproval(escrow, client, taskId);

    await expect(escrow.connect(client).completeTask(taskId, sig))
      .to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
    expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
    expect((await escrow.getTask(taskId)).status).to.equal(3n); // still Submitted
  });

  it("refuses to release a task whose verdict scored below the threshold", async function () {
    // The e2e finding: a junk repo scored 68, the client signed, and it paid out.
    const { taskId, deliverableHash } = await submittedTask();
    const before = await ethers.provider.getBalance(worker.address);

    const signed = await submitVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score: 68,
    });
    expect(signed.score).to.equal(68n);
    await expect(escrow.connect(verifier).submitVerdict(
      signed.taskId, signed.score, signed.nonce + 1n, signed.issuedAt, signed.signature
    )).to.be.reverted; // nonce changed after signing: signature no longer matches

    const verdict = await escrow.getVerdict(taskId);
    expect(verdict.score).to.equal(68n);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);

    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig))
      .to.be.revertedWithCustomError(escrow, "NoPassingVerdict");

    expect(await ethers.provider.getBalance(worker.address)).to.equal(before);
    expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
  });

  it("releases exactly at the threshold and above it", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    expect(await escrow.verificationThreshold()).to.equal(70n);

    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 70 });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);

    const sig = await clientApproval(escrow, client, taskId);
    const before = await ethers.provider.getBalance(worker.address);
    await expect(escrow.connect(client).completeTask(taskId, sig)).to.emit(escrow, "TaskCompleted");
    expect((await ethers.provider.getBalance(worker.address)) - before).to.equal(AMOUNT);
    expect(await escrow.totalEscrowed()).to.equal(0n);
  });

  it("accepts a valid verdict relayed by anyone", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    const signed = await signVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score: 95,
    });
    // The signature is the authority, so a third party can submit it.
    await escrow
      .connect(stranger)
      .submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
  });

  it("rejects a replayed verdict on the same task", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    const signed = await signVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score: 95,
    });
    await escrow.connect(verifier).submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature);

    await expect(
      escrow.connect(verifier).submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "VerdictNonceUsed");
  });

  it("rejects a verdict signed for a different task", async function () {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const deadline = now + 2 * HOUR + 120;
    const deliverable = ethers.keccak256(ethers.toUtf8Bytes("work"));

    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, deliverable, { value: AMOUNT });
    await escrow.connect(worker).submitWork(1, ...(await attestationArgs(escrow, worker, 1)));
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, deliverable, { value: AMOUNT });
    await escrow.connect(worker).submitWork(2, ...(await attestationArgs(escrow, worker, 2)));

    // Verdict names task 1; task 2 must not accept it.
    const signed = await signVerdict(escrow, verifier, {
      taskId: 1,
      worker: worker.address,
      
      score: 95,
    });
    await expect(
      escrow.connect(verifier).submitVerdict(2, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");

    // The same signature is still valid for the task it names.
    await escrow.connect(verifier).submitVerdict(1, signed.score, signed.nonce, signed.issuedAt, signed.signature);
    expect(await escrow.hasPassingVerdict(1)).to.equal(true);
    expect(await escrow.hasPassingVerdict(2)).to.equal(false);
  });

  it("rejects a verdict that names a different deliverable", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    const other = ethers.keccak256(ethers.toUtf8Bytes("someone else's repo"));
    const signed = await signVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash: other,
      score: 99,
    });
    await expect(
      escrow.connect(verifier).submitVerdict(taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");
    expect(deliverableHash).to.not.equal(other);
  });

  it("rejects a verdict signed by anyone but the verifier", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    const signed = await signVerdict(escrow, stranger, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score: 99,
    });
    await expect(
      escrow.connect(stranger).submitVerdict(taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");
  });

  it("rejects a stale verdict", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const signed = await signVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score: 99,
      issuedAt: now - 2 * 24 * HOUR, // older than VERDICT_MAX_AGE
    });
    await expect(
      escrow.connect(verifier).submitVerdict(taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "VerdictNotFresh");
  });

  it("rejects a score outside 0-100", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    const signed = await signVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score: 500,
    });
    await expect(
      escrow.connect(verifier).submitVerdict(taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "InvalidScore");
  });

  it("judges a verdict against the threshold captured when it was accepted", async function () {
    // Snapshot semantics: a policy change cannot strand a task that already passed.
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 75 });
    expect((await escrow.getVerdict(taskId)).threshold).to.equal(70n);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);

    await escrow.connect(owner).setVerificationThreshold(80);
    // Still releasable: it passed under the bar in force when the verdict landed.
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig)).to.emit(escrow, "TaskCompleted");
  });

  it("applies the new threshold to verdicts submitted after the change", async function () {
    await escrow.connect(owner).setVerificationThreshold(80);
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 75 });
    expect((await escrow.getVerdict(taskId)).threshold).to.equal(80n);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);

    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig))
      .to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
  });

  it("fails closed while no verifier is configured", async function () {
    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    const bareEscrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });

    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await bareEscrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    await bareEscrow.connect(worker).submitWork(1, ...(await attestationArgs(bareEscrow, worker, 1)));

    const signed = await signVerdict(bareEscrow, verifier, {
      taskId: 1,
      worker: worker.address,
      
      score: 99,
    });
    await expect(
      bareEscrow.connect(verifier).submitVerdict(1, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(bareEscrow, "NotVerifier");
  });

  it("does not let an owner batch bypass the gate", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    const sig = await clientApproval(escrow, client, taskId);
    await expect(
      escrow.connect(owner).batchSettle([taskId], [AMOUNT], [sig])
    ).to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
    expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
  });

  it("lets the worker claim the escrow after the deadline when the verdict passed", async function () {
    // A client who goes quiet must not lock a verified worker's money forever.
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const deadline = now + 2 * HOUR;
    const deliverable = ethers.keccak256(ethers.toUtf8Bytes("verified work"));
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, deadline, deliverable, { value: AMOUNT });
    await escrow.connect(worker).submitWork(1, ...(await attestationArgs(escrow, worker, 1)));
    await submitVerdict(escrow, verifier, { taskId: 1, worker: worker.address,  score: 100 });

    await ethers.provider.send("evm_setNextBlockTimestamp", [deadline + 1]);
    const before = await ethers.provider.getBalance(worker.address);
    const tx = await escrow.connect(worker).claimVerifiedTask(1);
    const receipt = await tx.wait();
    const gas = receipt.gasUsed * receipt.gasPrice;
    const after = await ethers.provider.getBalance(worker.address);

    await expect(tx).to.emit(escrow, "TaskClaimedByWorker").withArgs(1n, worker.address, AMOUNT);
    // The worker pays its own gas, so net of gas the payout is exactly the escrow.
    expect(after + gas - before).to.equal(AMOUNT);
    expect((await escrow.getTask(1)).status).to.equal(5n); // Completed
    expect(await escrow.totalEscrowed()).to.equal(0n);

    // Single-shot: no second payout.
    await expect(escrow.connect(worker).claimVerifiedTask(1))
      .to.be.revertedWithCustomError(escrow, "NotSubmitted");
    // And the client can no longer release it either.
    const sig = await clientApproval(escrow, client, 1);
    await expect(escrow.connect(client).completeTask(1, sig))
      .to.be.revertedWithCustomError(escrow, "NotSubmitted");
  });

  it("refuses a worker claim before the deadline", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 100 });
    await expect(escrow.connect(worker).claimVerifiedTask(taskId))
      .to.be.revertedWithCustomError(escrow, "DeadlineNotPassed");
  });

  it("refuses a worker claim without a passing verdict", async function () {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const deadline = now + 2 * HOUR;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    await escrow.connect(worker).submitWork(1, ...(await attestationArgs(escrow, worker, 1)));
    await submitVerdict(escrow, verifier, {
      taskId: 1,
      worker: worker.address,
      
      score: 68,
    });

    await ethers.provider.send("evm_setNextBlockTimestamp", [deadline + 1]);
    await expect(escrow.connect(worker).claimVerifiedTask(1))
      .to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
    expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
  });

  it("refuses a claim from anyone but the worker", async function () {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const deadline = now + 2 * HOUR;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    await escrow.connect(worker).submitWork(1, ...(await attestationArgs(escrow, worker, 1)));
    await submitVerdict(escrow, verifier, {
      taskId: 1,
      worker: worker.address,
      
      score: 100,
    });

    await ethers.provider.send("evm_setNextBlockTimestamp", [deadline + 1]);
    await expect(escrow.connect(stranger).claimVerifiedTask(1))
      .to.be.revertedWithCustomError(escrow, "NotWorker");
  });

  it("exposes the exact typed-data domain the verifier signs against", async function () {
    const domain = await verdictDomain(escrow);
    const onChain = await escrow.eip712Domain();
    expect(onChain[1]).to.equal(domain.name); // name
    expect(onChain[2]).to.equal(domain.version); // version
    expect(onChain[3]).to.equal(BigInt(domain.chainId)); // chainId
    expect(onChain[4]).to.equal(domain.verifyingContract); // verifyingContract
    expect(VERDICT_TYPES.Verdict.map((f) => f.name)).to.deep.equal([
      "taskId",
      "worker",
      "deliverableHash",
      "score",
      "nonce",
      "issuedAt",
    ]);
  });
});
