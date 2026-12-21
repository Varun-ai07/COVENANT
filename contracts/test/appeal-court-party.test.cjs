const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { attestationArgs } = require("./helpers/attestation.cjs");

/**
 * F4 — the appeal court may not be a party to the task it decides.
 *
 * resolveAppeal is onlyOwner and rewrites the split to anything, and it read the
 * client and worker only to pick a payee. An owner that was the client could award
 * itself the whole escrow at the highest court. The arbiter is refused when it is
 * a party (submitRuling) and the escrow refuses a party settlement
 * (settleDisputedTask); this is the same rule one level up.
 *
 * When the owner IS a party the appeal cannot be answered by that owner: ownership
 * is transferable, so the court is handed to a non-party. The cost is liveness -
 * an appeal a party-owner will not hand over stays open - not safety.
 */
describe("CovenantArbitration — a party cannot sit as the appeal court", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");
  const BOND = ethers.parseEther("0.2");
  const RULING = { ClientWins: 1, WorkerWins: 2, Split: 3 };

  let identity, escrow, arbitration;
  let owner, client, worker, verifier, arbiter, stranger;

  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;

  beforeEach(async function () {
    [owner, client, worker, verifier, arbiter, stranger] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
    await escrow.setVerifier(verifier.address);

    const Arbitration = await ethers.getContractFactory("CovenantArbitration");
    arbitration = await upgrades.deployProxy(
      Arbitration,
      [await escrow.getAddress(), arbiter.address],
      { kind: "uups" }
    );
    await escrow.setAuthorizedArbitration(await arbitration.getAddress());
  });

  async function challengedDispute(taskClient) {
    const deadline = (await now()) + HOUR + 120;
    await escrow
      .connect(taskClient)
      .createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await arbitration.connect(taskClient).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();

    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    const { chainId } = await ethers.provider.getNetwork();
    const message = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, RULING.WorkerWins, 0, chainId, await arbitration.getAddress()]
    );
    const sig = await arbiter.signMessage(ethers.getBytes(message));
    await arbitration.connect(arbiter).submitRuling(disputeId, RULING.WorkerWins, 0, sig);

    const needed = await arbitration.arbiterBondByDispute(disputeId);
    await arbitration.connect(worker).challengeRuling(disputeId, { value: needed });
    return { taskId, disputeId };
  }

  it("refuses the owner when the owner is the task's client", async function () {
    // The owner signer is the client here: it escrowed the money, and it is the
    // court. It must not be able to award itself 100% of it.
    const { disputeId } = await challengedDispute(owner);
    await expect(arbitration.connect(owner).resolveAppeal(disputeId, 10000))
      .to.be.revertedWithCustomError(arbitration, "Unauthorized");
    // The appeal is still open, so nothing settled behind the refusal.
    expect(await arbitration.challengeOpen(disputeId)).to.equal(true);
  });

  it("refuses the owner when the owner is the task's worker", async function () {
    const deadline = (await now()) + HOUR + 120;
    await escrow.connect(client).createTask(owner.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    await escrow.connect(owner).submitWork(taskId, ...(await attestationArgs(escrow, owner, taskId)));
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();

    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    const { chainId } = await ethers.provider.getNetwork();
    const message = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, RULING.ClientWins, 10000, chainId, await arbitration.getAddress()]
    );
    const sig = await arbiter.signMessage(ethers.getBytes(message));
    await arbitration.connect(arbiter).submitRuling(disputeId, RULING.ClientWins, 10000, sig);

    const needed = await arbitration.arbiterBondByDispute(disputeId);
    await arbitration.connect(client).challengeRuling(disputeId, { value: needed });

    await expect(arbitration.connect(owner).resolveAppeal(disputeId, 0))
      .to.be.revertedWithCustomError(arbitration, "Unauthorized");
  });

  it("still lets a non-party owner decide the appeal", async function () {
    const { disputeId } = await challengedDispute(client);
    await expect(arbitration.connect(owner).resolveAppeal(disputeId, 5000))
      .to.emit(arbitration, "AppealResolved");
    expect(await arbitration.appealResolved(disputeId)).to.equal(true);
    expect(await arbitration.finalClientBps(disputeId)).to.equal(5000);
  });
});
