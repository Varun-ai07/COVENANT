const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { attestationArgs } = require("./helpers/attestation.cjs");

/**
 * A void has to mean the dispute is gone, including everything hanging off it.
 *
 * voidDispute used to clear the stakes and stop there. A dispute that was ruled,
 * challenged, and then resolved elsewhere (the escrow owner settling the task
 * directly) could be voided with the challenge still open: the challenger's bond
 * stayed counted in `bondsHeld` with no way out, and the arbiter's bond stayed
 * counted in `committedBonds` against a dispute that no longer existed, so
 * `withdrawArbiterBond` could never free it. Both are the same class of defect:
 * a balance the contract's own getters cannot explain.
 *
 * The rule these tests pin down: nothing was decided, so nothing is forfeited.
 * The challenger gets its bond back in full, the arbiter's commitment is released,
 * and a voided dispute has no appeal left to answer.
 */
describe("CovenantArbitration — a void takes the challenge and the bonds with it", function () {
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

  async function ruleOn(disputeId, ruling, splitBps) {
    const { chainId } = await ethers.provider.getNetwork();
    const message = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, ruling, splitBps, chainId, await arbitration.getAddress()]
    );
    const sig = await arbiter.signMessage(ethers.getBytes(message));
    await arbitration.connect(arbiter).submitRuling(disputeId, ruling, splitBps, sig);
  }

  /// A dispute that has been ruled and challenged, and whose task the escrow owner
  /// has since settled by hand. This is the only route to a challenged dispute that
  /// can be voided: the arbiter/owner branch of voidDispute needs the task to have
  /// left Disputed, and the staleness window refuses a dispute that was ruled.
  async function challengedDisputeOnSettledTask() {
    const deadline = (await now()) + HOUR + 120;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();

    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    await ruleOn(disputeId, RULING.WorkerWins, 0);

    const needed = await arbitration.arbiterBondByDispute(disputeId);
    await arbitration.connect(worker).challengeRuling(disputeId, { value: needed });

    // The task leaves Disputed by another route, which is what makes a void
    // reachable while the challenge is still open.
    await escrow.connect(owner).settleDisputedTask(taskId, 10000);

    return { taskId, disputeId, needed };
  }

  it("returns the challenger's bond and clears the challenge", async function () {
    const { disputeId, needed } = await challengedDisputeOnSettledTask();

    expect(await arbitration.challengeOpen(disputeId)).to.equal(true);
    expect(await arbitration.challengeBond(disputeId)).to.equal(needed);
    expect(await arbitration.bondsHeld()).to.equal(BOND + needed);

    await expect(arbitration.connect(owner).voidDispute(disputeId))
      .to.emit(arbitration, "ChallengeBondReturned")
      .withArgs(disputeId, worker.address, needed);

    expect(await arbitration.challengeOpen(disputeId)).to.equal(false);
    expect(await arbitration.challengeBond(disputeId)).to.equal(0);
  });

  it("pays the bond back to the challenger, to the wei", async function () {
    const { disputeId, needed } = await challengedDisputeOnSettledTask();

    await expect(arbitration.connect(owner).voidDispute(disputeId))
      .to.changeEtherBalances([worker, arbitration], [needed, -needed]);
  });

  it("leaves no bond counted that the contract cannot explain", async function () {
    const { disputeId, needed } = await challengedDisputeOnSettledTask();

    await arbitration.connect(owner).voidDispute(disputeId);

    // bondsHeld is now exactly the arbiter's free bond: no challenge bond, no
    // committed ruling bond. That is the invariant that was broken.
    expect(await arbitration.bondsHeld()).to.equal(BOND);
    expect(await arbitration.committedBonds()).to.equal(0);
    expect(await arbitration.arbiterBondByDispute(disputeId)).to.equal(0);

    // And the whole balance can be accounted for and taken out: the arbiter's bond
    // is free, and nothing is left behind once it withdraws.
    const held = await ethers.provider.getBalance(await arbitration.getAddress());
    expect(held).to.equal(BOND);
    await arbitration.connect(arbiter).withdrawArbiterBond(BOND);
    expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(0);
    expect(await arbitration.bondsHeld()).to.equal(0);
    expect(needed).to.be.greaterThan(0);
  });

  it("refuses an appeal on a dispute that was voided", async function () {
    const { disputeId } = await challengedDisputeOnSettledTask();

    await arbitration.connect(owner).voidDispute(disputeId);

    await expect(arbitration.connect(owner).resolveAppeal(disputeId, 5000))
      .to.be.revertedWithCustomError(arbitration, "NoChallenge");
  });

  it("does not let the arbiter void a challenge to its own ruling", async function () {
    // Otherwise the arbiter erases the challenge and keeps the bond it would have
    // lost had the appeal reversed it.
    const { disputeId } = await challengedDisputeOnSettledTask();

    await expect(arbitration.connect(arbiter).voidDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "ChallengePending");

    // The challenge is untouched by the refusal.
    expect(await arbitration.challengeOpen(disputeId)).to.equal(true);
  });

  it("frees the arbiter bond when an unchallenged ruled dispute is voided", async function () {
    // The second half of the leak, and it needs no challenge at all: a ruled
    // dispute whose task was settled elsewhere, then voided, used to keep its
    // ruling bond committed forever.
    const deadline = (await now()) + HOUR + 120;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();

    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    await ruleOn(disputeId, RULING.ClientWins, 10000);
    const committed = await arbitration.arbiterBondByDispute(disputeId);
    expect(await arbitration.committedBonds()).to.equal(committed);

    await escrow.connect(owner).settleDisputedTask(taskId, 10000);
    await arbitration.connect(arbiter).voidDispute(disputeId);

    expect(await arbitration.committedBonds()).to.equal(0);
    await expect(arbitration.connect(arbiter).withdrawArbiterBond(BOND)).to.not.be.reverted;
  });

  it("still lets a stranger void an unruled dispute after the window", async function () {
    // The staleness escape hatch is unchanged: no ruling, no challenge, no bond
    // to return, stakes go back to their owners.
    const deadline = (await now()) + HOUR + 120;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();
    await arbitration.connect(client).stakeForDispute(disputeId, { value: ethers.parseEther("0.01") });

    await expect(arbitration.connect(stranger).voidDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "VoidWindowNotPassed");

    await ethers.provider.send("evm_increaseTime", [14 * 24 * HOUR + 1]);
    await ethers.provider.send("evm_mine", []);

    await expect(arbitration.connect(stranger).voidDispute(disputeId))
      .to.emit(arbitration, "DisputeVoidedAfterWindow");
    expect(await arbitration.totalStaked()).to.equal(0);
    expect(await arbitration.challengeOpen(disputeId)).to.equal(false);
  });
});
