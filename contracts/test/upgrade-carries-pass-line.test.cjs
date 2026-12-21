const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { submitVerdict, clientApproval } = require("./helpers/verdict.cjs");
const { submitAttested } = require("./helpers/attestation.cjs");

/**
 * The upgrade and the migration are one transaction.
 *
 * migratePassLine on its own leaves a window in which the new code is live and the
 * stored bar is still 70 - and on a Safe-owned proxy it is a separate proposal
 * nobody would think to make. upgradeToAndCall(impl, migratePassLine()) closes
 * both: the proxy upgrades and then delegatecalls the migration as itself, so the
 * onlyOwner check sees the proxy's owner.
 */
describe("CovenantEscrow — the upgrade carries the pass-line migration", function () {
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

  async function storeThreshold(value) {
    const slot = ethers.toBeHex(359, 32);
    const bytes = ethers.getBytes(await ethers.provider.getStorage(await escrow.getAddress(), slot));
    bytes[31 - 20] = value;
    await network.provider.send("hardhat_setStorageAt", [await escrow.getAddress(), slot, ethers.hexlify(bytes)]);
    expect(await escrow.verificationThreshold()).to.equal(BigInt(value));
  }

  const migrateData = async () => {
    const art = await require("hardhat").artifacts.readArtifact("CovenantEscrow");
    return new ethers.Interface(art.abi).encodeFunctionData("migratePassLine", []);
  };

  it("upgradeToAndCall(impl, migratePassLine()) upgrades and migrates atomically", async function () {
    await storeThreshold(70);

    const Impl = await ethers.getContractFactory("CovenantEscrow");
    const implAddr = await upgrades.deployImplementation(Impl, { kind: "uups" });

    const tx = await escrow.connect(owner).upgradeToAndCall(implAddr, await migrateData());
    await expect(tx).to.emit(escrow, "VerificationThresholdUpdated").withArgs(80);
    expect(await escrow.verificationThreshold()).to.equal(80n);

    // The proxy still has its wiring.
    expect(await escrow.verifier()).to.equal(verifier.address);
    expect(await escrow.identity()).to.equal(await identity.getAddress());
  });

  it("after the atomic upgrade, a stale 75-at-70 stays refused and a fresh 85 releases", async function () {
    await storeThreshold(70);
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow.connect(client).createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    const { attestationHash } = await submitAttested(escrow, worker, taskId);
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash: attestationHash, score: 75 });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);

    const Impl = await ethers.getContractFactory("CovenantEscrow");
    const implAddr = await upgrades.deployImplementation(Impl, { kind: "uups" });
    await escrow.connect(owner).upgradeToAndCall(implAddr, await migrateData());

    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash: attestationHash, score: 85, nonce: 2 });
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
    const sig = await clientApproval(escrow, client, taskId);
    await expect(escrow.connect(client).completeTask(taskId, sig)).to.emit(escrow, "TaskCompleted");
  });

  it("a caller who is not the proxy owner cannot run the migration through upgradeToAndCall", async function () {
    await storeThreshold(70);
    const Impl = await ethers.getContractFactory("CovenantEscrow");
    const implAddr = await upgrades.deployImplementation(Impl, { kind: "uups" });
    await expect(escrow.connect(client).upgradeToAndCall(implAddr, await migrateData()))
      .to.be.revertedWith("Ownable: caller is not the owner");
  });
});
