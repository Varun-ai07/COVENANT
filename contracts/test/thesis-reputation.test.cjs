const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { submitVerdict, clientApproval } = require("./helpers/verdict.cjs");
const { attestationArgs, hashStruct } = require("./helpers/attestation.cjs");

/**
 * Fix 1 — reputation must actually move.
 *
 * Before fix/thesis every agent sat at 500 (MAX_REPUTATION / 2) from registration
 * onward: CovenantIdentity.register() set the score and nothing in the protocol
 * ever wrote it again. These tests pin the new behaviour: completion, failure and
 * dispute outcome each move the score, only the escrow can do it, and the score
 * stays inside [0, 1000].
 */
describe("Thesis fix 1 — reputation moves with task outcomes", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");

  let identity, escrow, arbitration;
  let owner, client, worker, verifier, arbiter, stranger;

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
    await arbitration.connect(arbiter).postArbiterBond({ value: ethers.parseEther("1") });

    // Only the escrow may move a score.
    await identity.setReputationAuthority(await escrow.getAddress());

    const stake = ethers.parseEther("0.01");
    const root = ethers.ZeroHash;
    await identity.connect(worker).register(0, root, { value: stake });
    await identity.connect(client).register(0, root, { value: stake });
  });

  async function fundedTask(amount = AMOUNT) {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const deadline = now + 2 * HOUR + 120;
    await escrow.connect(client).createTask(worker.address, amount, deadline, ethers.ZeroHash, { value: amount });
    return { taskId: 1n, deadline };
  }

  it("starts every agent at 500 (the old dead value)", async function () {
    expect(await identity.reputationOf(worker.address)).to.equal(500n);
    expect(await identity.reputationOf(client.address)).to.equal(500n);
  });

  it("moves the worker and client reputation after a completed task", async function () {
    const { taskId } = await fundedTask();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await submitVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      
      score: 90,
    });
    const sig = await clientApproval(escrow, client, taskId);

    await expect(escrow.connect(client).completeTask(taskId, sig))
      .to.emit(identity, "ReputationUpdated")
      .withArgs(worker.address, 500n, 550n, 50n, ethers.keccak256(ethers.toUtf8Bytes("TASK_COMPLETED")));

    expect(await identity.reputationOf(worker.address)).to.equal(550n);
    expect(await identity.reputationOf(client.address)).to.equal(510n);
  });

  it("moves the worker reputation down after a failed task", async function () {
    const { taskId } = await fundedTask();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));

    await expect(escrow.connect(owner).failTask(taskId, ethers.ZeroHash))
      .to.emit(identity, "ReputationUpdated")
      .withArgs(worker.address, 500n, 400n, -100n, ethers.keccak256(ethers.toUtf8Bytes("TASK_FAILED")));

    expect(await identity.reputationOf(worker.address)).to.equal(400n);
    // A failed task is not a client failure: the client was refunded and keeps its score.
    expect(await identity.reputationOf(client.address)).to.equal(500n);
  });

  it("penalises a worker who lets the deadline pass without submitting", async function () {
    const { taskId, deadline } = await fundedTask();
    await ethers.provider.send("evm_setNextBlockTimestamp", [deadline + 1]);
    await escrow.connect(client).refundExpiredTask(taskId);
    expect(await identity.reputationOf(worker.address)).to.equal(400n);
  });

  it("moves both scores on a dispute outcome", async function () {
    const { taskId } = await fundedTask();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await escrow.connect(client).disputeTask(taskId);
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);

    const { chainId } = await ethers.provider.getNetwork();
    const rulingHash = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [1, 1, 0, chainId, await arbitration.getAddress()]
    );
    const rulingSig = await arbiter.signMessage(ethers.getBytes(rulingHash));
    await arbitration.connect(arbiter).submitRuling(1, 1, 0, rulingSig); // ClientWins

    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(1);

    // client wins outright: worker -100, client +10
    expect(await identity.reputationOf(worker.address)).to.equal(400n);
    expect(await identity.reputationOf(client.address)).to.equal(510n);
  });

  it("gives the worker a bonus and the client a penalty when the worker wins", async function () {
    const { taskId } = await fundedTask();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await escrow.connect(client).disputeTask(taskId);
    await arbitration.connect(worker).createDispute(taskId, ethers.ZeroHash);

    const { chainId } = await ethers.provider.getNetwork();
    const rulingHash = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [1, 2, 0, chainId, await arbitration.getAddress()]
    );
    const rulingSig = await arbiter.signMessage(ethers.getBytes(rulingHash));
    await arbitration.connect(arbiter).submitRuling(1, 2, 0, rulingSig); // WorkerWins

    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(1);

    expect(await identity.reputationOf(worker.address)).to.equal(550n);
    expect(await identity.reputationOf(client.address)).to.equal(450n);
  });

  it("refuses a reputation write from anyone but the authority", async function () {
    const reason = ethers.keccak256(ethers.toUtf8Bytes("TASK_COMPLETED"));
    await expect(
      identity.connect(stranger).applyReputationDelta(worker.address, 50, reason)
    ).to.be.revertedWithCustomError(identity, "NotReputationAuthority");

    await expect(
      identity.connect(owner).applyReputationDelta(worker.address, 50, reason)
    ).to.be.revertedWithCustomError(identity, "NotReputationAuthority");
  });

  it("refuses an oversized single delta", async function () {
    const reason = ethers.keccak256(ethers.toUtf8Bytes("TASK_COMPLETED"));
    await identity.setReputationAuthority(owner.address);
    await expect(
      identity.connect(owner).applyReputationDelta(worker.address, 201, reason)
    ).to.be.revertedWithCustomError(identity, "ReputationDeltaTooLarge");
    await expect(
      identity.connect(owner).applyReputationDelta(worker.address, -201, reason)
    ).to.be.revertedWithCustomError(identity, "ReputationDeltaTooLarge");
  });

  it("clamps the score to [0, 1000]", async function () {
    const reason = ethers.keccak256(ethers.toUtf8Bytes("TASK_FAILED"));
    await identity.setReputationAuthority(owner.address);

    for (let i = 0; i < 4; i++) {
      await identity.connect(owner).applyReputationDelta(worker.address, -200, reason);
    }
    expect(await identity.reputationOf(worker.address)).to.equal(0n);

    for (let i = 0; i < 8; i++) {
      await identity.connect(owner).applyReputationDelta(worker.address, 200, reason);
    }
    expect(await identity.reputationOf(worker.address)).to.equal(1000n);
  });

  it("does not invent reputation for an unregistered address", async function () {
    const reason = ethers.keccak256(ethers.toUtf8Bytes("TASK_COMPLETED"));
    await identity.setReputationAuthority(owner.address);
    await expect(
      identity.connect(owner).applyReputationDelta(stranger.address, 50, reason)
    ).to.be.revertedWithCustomError(identity, "NotRegistered");
    expect(await identity.reputationOf(stranger.address)).to.equal(0n);
  });

  it("still pays the worker when the identity contract refuses the reputation write", async function () {
    // Point the escrow at an identity contract that has not authorised it.
    const Identity = await ethers.getContractFactory("CovenantIdentity");
    const freshIdentity = await upgrades.deployProxy(
      Identity,
      [ethers.parseEther("0.001"), owner.address],
      { kind: "uups" }
    );
    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    const freshEscrow = await upgrades.deployProxy(Escrow, [await freshIdentity.getAddress()], { kind: "uups" });
    await freshEscrow.setVerifier(verifier.address);
    await freshIdentity.connect(worker).register(0, ethers.ZeroHash, { value: ethers.parseEther("0.01") });

    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await freshEscrow
      .connect(client)
      .createTask(worker.address, 1000, now + 2 * HOUR + 120, ethers.ZeroHash, { value: 1000 });
    await freshEscrow.connect(worker).submitWork(1, ...(await attestationArgs(freshEscrow, worker, 1)));
    await submitVerdict(freshEscrow, verifier, {
      taskId: 1,
      worker: worker.address,
      
      score: 90,
    });
    const sig = await clientApproval(freshEscrow, client, 1);

    const before = await ethers.provider.getBalance(worker.address);
    await expect(freshEscrow.connect(client).completeTask(1, sig))
      .to.emit(freshEscrow, "ReputationUpdateSkipped")
      .withArgs(worker.address, 50n, ethers.keccak256(ethers.toUtf8Bytes("TASK_COMPLETED")));
    const after = await ethers.provider.getBalance(worker.address);

    expect(after - before).to.equal(1000n);
    expect(await freshIdentity.reputationOf(worker.address)).to.equal(500n);
  });
});
