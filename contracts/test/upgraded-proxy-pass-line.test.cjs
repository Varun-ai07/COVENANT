const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { submitVerdict, clientApproval } = require("./helpers/verdict.cjs");
const { submitAttested } = require("./helpers/attestation.cjs");

/**
 * The pass line on an UPGRADED proxy, not a fresh deploy.
 *
 * A fresh deploy initialises verificationThreshold to PASS_SCORE, so the stored bar
 * and the pass line agree and this bug cannot be seen. The live proxy
 * (0x1764F36f...4B61) was initialised when the default was 70 and nothing has ever
 * called setVerificationThreshold, so every verdict on it was recorded against a
 * threshold of 70 - and hasPassingVerdict(31) reads true for a 95 today.
 *
 * After the upgrade, _requirePassingVerdict refuses a score below PASS_SCORE while
 * hasPassingVerdict compared only the recorded threshold: the tool layer's pre-check
 * would say "passes" and completeTask would then revert, and the verifier would see
 * a passing verdict and refuse to re-score, so the task could never be paid. This
 * test puts the proxy in the live state (threshold 70 in storage) and asserts the
 * two paths agree in both directions, before and after the migration.
 */
describe("CovenantEscrow — the pass line on a proxy that stored 70", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");
  // verificationThreshold lives at slot 359, byte offset 20 (pinned by
  // upgrade-storage-layout.test.cjs).
  const THRESHOLD_SLOT = 359;
  const THRESHOLD_OFFSET = 20;

  let identity, escrow;
  let owner, client, worker, verifier;

  beforeEach(async function () {
    [owner, client, worker, verifier] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
    await escrow.setVerifier(verifier.address);
    await identity.setReputationAuthority(await escrow.getAddress());
  });

  /** Put the proxy's stored bar where the live one has it: 70. */
  async function storeThresholdLikeLiveProxy(value) {
    const slot = ethers.toBeHex(THRESHOLD_SLOT, 32);
    const current = await ethers.provider.getStorage(await escrow.getAddress(), slot);
    const bytes = ethers.getBytes(current);
    // Solidity offsets count from the low-order byte, so byte offset 20 is index
    // 31 - 20 in the big-endian word.
    bytes[31 - THRESHOLD_OFFSET] = value;
    await network.provider.send("hardhat_setStorageAt", [await escrow.getAddress(), slot, ethers.hexlify(bytes)]);
    expect(await escrow.verificationThreshold()).to.equal(BigInt(value));
  }

  async function submittedTask() {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    const { attestationHash } = await submitAttested(escrow, worker, taskId);
    return { taskId, deliverableHash: attestationHash };
  }

  it("agrees with itself for a 95 recorded at 70, which is what the live proxy holds", async function () {
    await storeThresholdLikeLiveProxy(70);
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 95 });

    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig)).to.emit(escrow, "TaskCompleted");
  });

  it("refuses a 75 recorded at 70 in BOTH paths, so the pre-check cannot lie", async function () {
    await storeThresholdLikeLiveProxy(70);
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 75 });

    // The verdict is on record against a 70 threshold; the pass line is 80.
    expect((await escrow.getVerdict(taskId)).threshold).to.equal(70n);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig))
      .to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
  });

  it("emits passed=false for a 75, so the relay's own report matches the gate", async function () {
    await storeThresholdLikeLiveProxy(70);
    const { taskId, deliverableHash } = await submittedTask();
    const signed = await require("./helpers/verdict.cjs").signVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score: 75,
    });
    const tx = await escrow
      .connect(verifier)
      .submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature);
    await expect(tx).to.emit(escrow, "VerdictSubmitted").withArgs(taskId, 75, signed.nonce, false, deliverableHash);
  });

  it("migratePassLine moves the stored bar to the pass line, and the gate keeps working after it", async function () {
    await storeThresholdLikeLiveProxy(70);
    const { taskId, deliverableHash } = await submittedTask();

    await expect(escrow.connect(owner).migratePassLine())
      .to.emit(escrow, "VerificationThresholdUpdated")
      .withArgs(80);
    expect(await escrow.verificationThreshold()).to.equal(80n);
    // Idempotent: a second call is a no-op, not an error.
    await escrow.connect(owner).migratePassLine();

    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 80 });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig)).to.emit(escrow, "TaskCompleted");
  });

  it("only the owner can migrate, so the bar is not a public knob", async function () {
    await expect(escrow.connect(client).migratePassLine()).to.be.revertedWith("Ownable: caller is not the owner");
  });
});
