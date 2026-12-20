const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { attestationArgs, hashStruct } = require("./helpers/attestation.cjs");

/**
 * Fix 3 — dispute settlement must not destroy funds.
 *
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
 * Before fix/thesis CovenantArbitration.settleDispute() paid the client and the
 * worker out of its own balance, never debited escrow and never closed the task:
 * the client was paid twice, its escrow could never be released (completeTask,
 * cancelTask, refundExpiredTask and failTask all revert on a Disputed task), the
 * task stayed Disputed forever, and the 0.001 ETH dispute stakes had no exit.
 *
 * Now the arbiter calls escrow.settleDisputedTask(taskId, clientBps), which debits
 * totalEscrowed, pays both sides by basis points, closes the task as Settled and
 * lets arbitration return the stakes.
 */
describe("Thesis fix 3 — dispute settlement preserves funds", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("1");
  const STAKE = ethers.parseEther("0.001");

  let identity, escrow, arbitration;
  let owner, client, worker, arbiter, stranger;

  beforeEach(async function () {
    [owner, client, worker, arbiter, stranger] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });

    const Arbitration = await ethers.getContractFactory("CovenantArbitration");
    arbitration = await upgrades.deployProxy(
      Arbitration,
      [await escrow.getAddress(), arbiter.address],
      { kind: "uups" }
    );
    await escrow.setAuthorizedArbitration(await arbitration.getAddress());
    await arbitration.connect(arbiter).postArbiterBond({ value: ethers.parseEther("1") });
    await identity.setReputationAuthority(await escrow.getAddress());
  });

  async function disputedTask({ clientStakes = true, workerStakes = true } = {}) {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    await escrow.connect(worker).submitWork(1, ...(await attestationArgs(escrow, worker, 1)));
    await escrow.connect(client).disputeTask(1);
    await arbitration.connect(client).createDispute(1, ethers.ZeroHash);
    if (clientStakes) await arbitration.connect(client).stakeForDispute(1, { value: STAKE });
    if (workerStakes) await arbitration.connect(worker).stakeForDispute(1, { value: STAKE });
    return 1n;
  }

  async function rule(disputeId, ruling, splitBps) {
    const { chainId } = await ethers.provider.getNetwork();
    const hash = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, ruling, splitBps, chainId, await arbitration.getAddress()]
    );
    const sig = await arbiter.signMessage(ethers.getBytes(hash));
    await arbitration.connect(arbiter).submitRuling(disputeId, ruling, splitBps, sig);
  }

  it("pays the client once, closes the task and empties escrow when the client wins", async function () {
    const disputeId = await disputedTask();
    await rule(disputeId, 1, 0); // ClientWins

    const clientBefore = await ethers.provider.getBalance(client.address);
    const workerBefore = await ethers.provider.getBalance(worker.address);

    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(disputeId);

    const clientAfter = await ethers.provider.getBalance(client.address);
    const workerAfter = await ethers.provider.getBalance(worker.address);

    // The escrow amount comes back exactly once, plus the client's own stake and
    // STAKE_SLASH_BPS (50%) of the worker's forfeited stake.
    expect(clientAfter - clientBefore).to.equal(AMOUNT + STAKE + STAKE / 2n);
    // The worker keeps half of its stake; STAKE_SLASH_BPS of it goes to the client.
    expect(workerAfter - workerBefore).to.equal(STAKE / 2n);

    const task = await escrow.getTask(1);
    expect(task.status).to.equal(8n); // Settled — terminal
    expect(await escrow.totalEscrowed()).to.equal(0n);
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
    // Nothing is stranded in the arbitration contract.
    // The stakes are back with their owners; the only money left here is the
    // arbiter bond, which this contract holds on purpose.
    expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
  });

  it("pays the worker and returns the client stake minus the slash when the worker wins", async function () {
    const disputeId = await disputedTask();
    await rule(disputeId, 2, 0); // WorkerWins

    const clientBefore = await ethers.provider.getBalance(client.address);
    const workerBefore = await ethers.provider.getBalance(worker.address);

    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(disputeId);

    expect((await ethers.provider.getBalance(worker.address)) - workerBefore).to.equal(
      AMOUNT + STAKE + STAKE / 2n
    );
    expect((await ethers.provider.getBalance(client.address)) - clientBefore).to.equal(STAKE / 2n);
    expect(await escrow.totalEscrowed()).to.equal(0n);
    // The stakes are back with their owners; the only money left here is the
    // arbiter bond, which this contract holds on purpose.
    expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
  });

  it("splits by basis points and returns both stakes untouched on a split ruling", async function () {
    const disputeId = await disputedTask();
    await rule(disputeId, 3, 4000); // Split, worker's share = 4000 bps → client gets 60%

    const clientBefore = await ethers.provider.getBalance(client.address);
    const workerBefore = await ethers.provider.getBalance(worker.address);

    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(disputeId);

    const clientPaid = (await ethers.provider.getBalance(client.address)) - clientBefore;
    const workerPaid = (await ethers.provider.getBalance(worker.address)) - workerBefore;

    expect(clientPaid).to.equal(ethers.parseEther("0.6") + STAKE);
    expect(workerPaid).to.equal(ethers.parseEther("0.4") + STAKE);
    expect(clientPaid + workerPaid).to.equal(AMOUNT + 2n * STAKE);
    expect((await escrow.getTask(1)).status).to.equal(8n);
    expect(await escrow.totalEscrowed()).to.equal(0n);
  });

  it("cannot settle the same dispute twice", async function () {
    const disputeId = await disputedTask();
    await rule(disputeId, 1, 0);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(disputeId);

    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await expect(arbitration.connect(stranger).settleDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "AlreadySettled");
  });

  it("cannot settle a task twice through the escrow entry point", async function () {
    const disputeId = await disputedTask();
    await rule(disputeId, 1, 0);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(disputeId);

    await expect(
      escrow.connect(owner).settleDisputedTask(1, 5000)
    ).to.be.revertedWithCustomError(escrow, "NotDisputed");
  });

  it("leaves a settled task with no actionable path", async function () {
    const disputeId = await disputedTask();
    await rule(disputeId, 1, 0);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(disputeId);

    await expect(escrow.connect(client).completeTask(1, ethers.ZeroHash))
      .to.be.revertedWithCustomError(escrow, "NotSubmitted");
    await expect(escrow.connect(client).cancelTask(1))
      .to.be.revertedWithCustomError(escrow, "NotCancellable");
    await expect(escrow.connect(client).refundExpiredTask(1))
      .to.be.revertedWithCustomError(escrow, "NotActionable");
    await expect(escrow.connect(owner).failTask(1, ethers.ZeroHash))
      .to.be.revertedWithCustomError(escrow, "NotActionable");
  });

  it("refuses settleDisputedTask from anyone but the arbiter or owner", async function () {
    await disputedTask();
    await expect(
      escrow.connect(stranger).settleDisputedTask(1, 5000)
    ).to.be.revertedWithCustomError(escrow, "Unauthorized");
  });

  it("refuses an out-of-range split", async function () {
    await disputedTask();
    await expect(
      escrow.connect(owner).settleDisputedTask(1, 10001)
    ).to.be.revertedWithCustomError(escrow, "InvalidBps");
  });

  it("lets the owner settle a dispute when the arbiter is unavailable", async function () {
    await disputedTask();
    await expect(escrow.connect(owner).settleDisputedTask(1, 10000))
      .to.emit(escrow, "TaskSettled")
      .withArgs(1n, AMOUNT, 0n, 10000);
    expect((await escrow.getTask(1)).status).to.equal(8n);
    expect(await escrow.totalEscrowed()).to.equal(0n);
  });

  it("settles a dispute where nobody staked without stranding anything", async function () {
    const disputeId = await disputedTask({ clientStakes: false, workerStakes: false });
    await rule(disputeId, 3, 5000);

    const clientBefore = await ethers.provider.getBalance(client.address);
    const workerBefore = await ethers.provider.getBalance(worker.address);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(disputeId);

    expect((await ethers.provider.getBalance(client.address)) - clientBefore).to.equal(ethers.parseEther("0.5"));
    expect((await ethers.provider.getBalance(worker.address)) - workerBefore).to.equal(ethers.parseEther("0.5"));
    // The stakes are back with their owners; the only money left here is the
    // arbiter bond, which this contract holds on purpose.
    expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
  });

  it("releases stakes when the dispute goes moot (voidDispute)", async function () {
    const disputeId = await disputedTask();
    // The owner settles the task directly before the arbiter rules, so the task is
    // no longer Disputed and settleDispute() would revert forever.
    await escrow.connect(owner).settleDisputedTask(1, 10000);

    const clientBefore = await ethers.provider.getBalance(client.address);
    const workerBefore = await ethers.provider.getBalance(worker.address);
    await arbitration.connect(arbiter).voidDispute(disputeId);

    expect((await ethers.provider.getBalance(client.address)) - clientBefore).to.equal(STAKE);
    expect((await ethers.provider.getBalance(worker.address)) - workerBefore).to.equal(STAKE);
    // The stakes are back with their owners; the only money left here is the
    // arbiter bond, which this contract holds on purpose.
    expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
  });

  it("refuses voidDispute while the task is still disputed", async function () {
    const disputeId = await disputedTask();
    await expect(arbitration.connect(arbiter).voidDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "NotDisputable");
  });

  it("refuses voidDispute from a non-arbiter inside the staleness window", async function () {
    const disputeId = await disputedTask();
    await escrow.connect(owner).settleDisputedTask(1, 10000);
    // A stranger only gets the window path once it has passed; before then the call
    // is refused. (After the window it succeeds by design; see
    // adversarial-arbitration.test.cjs.)
    await expect(arbitration.connect(stranger).voidDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "VoidWindowNotPassed");
  });
});
