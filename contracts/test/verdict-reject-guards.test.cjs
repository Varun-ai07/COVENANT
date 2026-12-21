const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { submitVerdict } = require("./helpers/verdict.cjs");
const { submitAttested } = require("./helpers/attestation.cjs");

/**
 * F3 — the refund path carries the same three guards as the release path.
 *
 * rejectByVerdict refunds the client on a verdict it checked only for score below
 * threshold: no signer != 0, no signer != party, and (before F1) no signer ==
 * verifier. It is the mirror of completeTask, and it moves money, so it has to be
 * gated the same way. A legacy self-judged failing verdict could force a refund,
 * and a verdict from a rotated-out key could force one too.
 */
describe("rejectByVerdict — the same guards as the release path", function () {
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

  it("refuses a failing verdict from a verifier that has since been rotated out", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 20 });

    await escrow.connect(owner).setVerifier(stranger.address);

    await expect(escrow.connect(stranger).rejectByVerdict(taskId))
      .to.be.revertedWithCustomError(escrow, "NoVerdict");
    // The escrow still holds the client's money; nothing was refunded on a verdict
    // whose signer no longer holds the office.
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(AMOUNT);
    expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
  });

  it("refuses a failing verdict recorded in an epoch that is over, even from the same address", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 20 });

    await escrow.connect(owner).setVerifier(stranger.address);
    await escrow.connect(owner).setVerifier(verifier.address);

    await expect(escrow.connect(verifier).rejectByVerdict(taskId))
      .to.be.revertedWithCustomError(escrow, "NoVerdict");
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(AMOUNT);
  });

  it("still refunds on a failing verdict from the live verifier", async function () {
    const { taskId, deliverableHash } = await submittedTask();
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 20 });

    const before = await ethers.provider.getBalance(client.address);
    await escrow.connect(stranger).rejectByVerdict(taskId);
    const after = await ethers.provider.getBalance(client.address);
    expect(after - before).to.equal(AMOUNT);
    expect(await escrow.totalEscrowed()).to.equal(0n);
  });
});
