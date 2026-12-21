const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { submitVerdict, clientApproval } = require("./helpers/verdict.cjs");
const { submitAttested } = require("./helpers/attestation.cjs");

/**
 * F2 — one pass line across the contract, the verifier and the tool layer.
 *
 * The verifier's bands are 0-39 fail, 40-69 inconclusive, 80-100 pass
 * (mcp/src/lib/verify.ts). The escrow's threshold used to be settable anywhere
 * from 1 to 100 with no reference to them, so setVerificationThreshold(30) paid
 * out on a 35 - a score the verifier calls a failure - and
 * setVerificationThreshold(85) refused an 80, the lowest score the verifier can
 * ever call a pass.
 *
 * The invariant: the escrow's bar stays inside [MIN_VERIFICATION_THRESHOLD,
 * MAX_VERIFICATION_THRESHOLD] = [one above the verifier's highest non-pass score,
 * the verifier's lowest passing score] = [70, 80], so no score the verifier calls
 * a failure or an inconclusive can release money, and the lowest score it calls a
 * pass always can.
 */
describe("CovenantEscrow — the pass line is the verifier's pass line", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");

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

  async function submittedTask() {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    const { attestationHash } = await submitAttested(escrow, worker, taskId);
    return { taskId, deliverableHash: attestationHash };
  }

  it("the band the contract enforces is the verifier's band", async function () {
    expect(await escrow.MIN_VERIFICATION_THRESHOLD()).to.equal(70n); // 69 (inconclusive max) + 1
    expect(await escrow.MAX_VERIFICATION_THRESHOLD()).to.equal(80n); // PASS_BAND_MIN
    expect(await escrow.verificationThreshold()).to.equal(70n); // default unchanged
  });

  it("direction 1 — the bar cannot be set below the verifier's non-pass bands, so a 35 can never pay", async function () {
    // The reported exploit: threshold 30 let a 35 - a fail-band score - pay out.
    for (const bad of [1, 30, 45, 69]) {
      await expect(escrow.connect(owner).setVerificationThreshold(bad))
        .to.be.revertedWithCustomError(escrow, "ThresholdOutOfBand");
    }
    expect(await escrow.verificationThreshold()).to.equal(70n);

    // And at the lowest bar the contract allows, a fail-band score still refuses.
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 35 });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig))
      .to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
    // The client's money is still there, and the failing verdict can refund it.
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(AMOUNT);
  });

  it("direction 2 — the bar cannot be set above the lowest passing score, so an 80 always pays", async function () {
    // The reported exploit: threshold 85 refused an 80, the lowest pass.
    for (const bad of [81, 85, 100]) {
      await expect(escrow.connect(owner).setVerificationThreshold(bad))
        .to.be.revertedWithCustomError(escrow, "ThresholdOutOfBand");
    }

    await escrow.connect(owner).setVerificationThreshold(80);
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 80 });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig)).to.emit(escrow, "TaskCompleted");
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
  });

  it("an inconclusive score never releases, at either end of the band", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 45 });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);

    await escrow.connect(owner).setVerificationThreshold(80);
    const second = await submittedTask();
    await submitVerdict(escrow, verifier, {
      taskId: second.taskId,
      worker: worker.address,
      deliverableHash: second.deliverableHash,
      score: 69,
    });
    expect(await escrow.hasPassingVerdict(second.taskId)).to.equal(false);
  });

  it("the tool layer's threshold is the contract's floor, not a third number", async function () {
    // mcp/src/lib/verdict.ts pins VERDICT_THRESHOLD and verify.ts bands on it, so
    // this is the number the client side calls a pass. It has to be the contract's
    // own floor, or a client would classify a score the escrow refuses.
    const fs = require("fs");
    const path = require("path");
    const source = fs.readFileSync(
      path.join(__dirname, "..", "..", "mcp", "src", "lib", "verdict.ts"),
      "utf-8"
    );
    const match = /export const VERDICT_THRESHOLD = (\d+);/.exec(source);
    expect(match, "VERDICT_THRESHOLD is not declared in mcp/src/lib/verdict.ts").to.not.equal(null);
    expect(BigInt(match[1])).to.equal(await escrow.MIN_VERIFICATION_THRESHOLD());
  });
});
