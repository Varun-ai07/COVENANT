const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { submitVerdict, clientApproval } = require("./helpers/verdict.cjs");
const { submitAttested } = require("./helpers/attestation.cjs");

/**
 * F1 — rotating the verifier withdraws the outgoing key's authority.
 *
 * setVerifier is the only response to a compromised verifier key. Before this, a
 * verdict the old key had already signed stayed a permanent release licence: the
 * gate never compared verdict.signer with the live verifier and nothing expired.
 * A task scored 90 by the configured verifier, then setVerifier(stranger), still
 * returned hasPassingVerdict == true.
 *
 * A verdict now carries the verifier epoch it was accepted in, and only the live
 * signer in the live epoch can release or refund. The epoch (rather than only the
 * address) is what stops a rotate-back from reviving verdicts issued while a key
 * was compromised.
 */
describe("CovenantEscrow — a rotated-out verifier keeps no authority", function () {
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

  it("a 90 from the old verifier stops being a release licence the moment the verifier rotates", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 90 });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);

    await escrow.connect(owner).setVerifier(stranger.address);

    // The verdict is still on record - it is evidence - but it releases nothing.
    expect((await escrow.getVerdict(taskId)).score).to.equal(90n);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig))
      .to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(AMOUNT);
  });

  it("the new verifier can re-issue the verdict and the task completes, so rotation does not strand money", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 90 });
    await escrow.connect(owner).setVerifier(stranger.address);

    // Same deliverable, same score, signed by the key that holds the office now.
    await submitVerdict(escrow, stranger, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score: 90,
      nonce: 2,
    });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);

    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig)).to.emit(escrow, "TaskCompleted");
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
  });

  it("rotating back to the old key does not revive the verdicts it issued", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 90 });

    await escrow.connect(owner).setVerifier(stranger.address);
    await escrow.connect(owner).setVerifier(verifier.address);

    // The signer is the live verifier again, but its verdict belongs to an epoch
    // that is over: a key that was replaced stays revoked.
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig))
      .to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
  });

  it("a verdict recorded in the live epoch still releases, so the gate is not a blanket refusal", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 90 });
    expect(await escrow.verdictEpoch(taskId)).to.equal(await escrow.verifierEpoch());
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig)).to.emit(escrow, "TaskCompleted");
  });
});
