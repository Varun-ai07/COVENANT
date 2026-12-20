const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { signVerdict, submitVerdict } = require("./helpers/verdict.cjs");
const { submitAttested } = require("./helpers/attestation.cjs");

/**
 * The reject path.
 *
 * A failing verdict used to record a number and nothing else: failTask is limited
 * to the owner, arbitration and settlement, so the verifier's own reject branch
 * reverted and the client's money sat in escrow until someone with another role
 * intervened. rejectByVerdict closes that, and it is gated exactly like the
 * release: money moves only on a verdict the verifier signed, and only a failing
 * one. The relay is permissionless because the signature is the authority.
 */
describe("rejectByVerdict — the other half of the verdict gate", function () {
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
    await identity.setReputationAuthority(await escrow.getAddress());
  });

  async function submittedTask() {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    const { attestationHash } = await submitAttested(escrow, worker, 1n);
    return { taskId: 1n, deliverableHash: attestationHash };
  }

  it("refunds the client on a failing verdict, relayed by anyone", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 40 });

    const before = await ethers.provider.getBalance(client.address);
    await escrow.connect(stranger).rejectByVerdict(taskId);
    const after = await ethers.provider.getBalance(client.address);

    expect(after - before).to.equal(AMOUNT);
    expect(await escrow.totalEscrowed()).to.equal(0n);
    expect((await escrow.getTask(taskId)).status).to.equal(6n); // Failed
  });

  it("refuses when no verdict is on record", async function () {
    const { taskId } = await submittedTask();
    await expect(escrow.connect(stranger).rejectByVerdict(taskId)).to.be.revertedWithCustomError(
      escrow,
      "NoVerdict"
    );
  });

  it("refuses when the verdict passed, so it is not a second release path", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 95 });
    await expect(escrow.connect(stranger).rejectByVerdict(taskId)).to.be.revertedWithCustomError(
      escrow,
      "VerdictPassed"
    );
  });

  it("refuses a verdict recorded for a different deliverable", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 95 });
    // A later submission cannot exist, so the mismatch is built directly: sign a
    // failing verdict over a hash that is not this task's deliverable.
    const other = ethers.keccak256(ethers.toUtf8Bytes("another deliverable"));
    const signed = await signVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash: other,
      score: 10,
      nonce: 2,
    });
    await expect(
      escrow.connect(verifier).submitVerdict(taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");
  });

  it("refuses on a task that was never submitted", async function () {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    await expect(escrow.connect(stranger).rejectByVerdict(1n)).to.be.revertedWithCustomError(
      escrow,
      "NotSubmitted"
    );
  });

  it("cannot be used twice, and the escrow is empty afterwards", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 20 });
    await escrow.connect(stranger).rejectByVerdict(taskId);
    await expect(escrow.connect(stranger).rejectByVerdict(taskId)).to.be.revertedWithCustomError(
      escrow,
      "NotSubmitted"
    );
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
  });

  it("penalises the worker's reputation, the same as any other failure", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await identity.connect(worker).register(0, ethers.ZeroHash, { value: ethers.parseEther("0.01") });
    const before = await identity.reputationOf(worker.address);

    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 30 });
    await escrow.connect(stranger).rejectByVerdict(taskId);

    expect(await identity.reputationOf(worker.address)).to.equal(before - 100n);
  });

  it("leaves a passing verdict releasable by the client", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 90 });
    await expect(escrow.connect(stranger).rejectByVerdict(taskId)).to.be.revertedWithCustomError(
      escrow,
      "VerdictPassed"
    );
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
  });
});
