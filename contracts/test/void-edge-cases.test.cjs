const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { attestationArgs } = require("./helpers/attestation.cjs");

/**
 * Follow-up to void-clears-challenge.test.cjs, covering the three gaps a review
 * named. Nothing here is a new defect; each case pins a state the fix could
 * regress into.
 *
 *  1. The challenge bond equal to the arbiter bond. That is the floor (a challenger
 *     matches the bond it is challenging), and the one place a mis-signed
 *     `bondsHeld -=` would underflow, since both decrements are the same number.
 *  2. A void after the appeal already resolved. Structurally unreachable today -
 *     resolveAppeal clears challengeOpen, and voidDispute only refunds a bond it
 *     finds - which is exactly why it should be pinned: the money must not move
 *     twice if that ever stops being true.
 *  3. balance == totalStaked + bondsHeld after every step, not only at the end of
 *     one path. Intermediate states are where a leak shows up first.
 */
describe("CovenantArbitration — void edge cases", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");
  const RULING = { ClientWins: 1, WorkerWins: 2, Split: 3 };

  let identity, escrow, arbitration;
  let owner, client, worker, verifier, arbiter, stranger;

  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
  const arbAddress = () => arbitration.getAddress();
  const balance = async () => ethers.provider.getBalance(arbAddress());

  /// balance is exactly the money the contract says it owes, at any moment.
  const expectSolvent = async (label) => {
    const held = await balance();
    const owed = (await arbitration.totalStaked()) + (await arbitration.bondsHeld());
    expect(held, `balance != totalStaked + bondsHeld after ${label}`).to.equal(owed);
  };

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
    await escrow.setAuthorizedArbitration(await arbAddress());
  });

  async function ruleOn(disputeId, ruling, splitBps) {
    const { chainId } = await ethers.provider.getNetwork();
    const message = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, ruling, splitBps, chainId, await arbAddress()]
    );
    const sig = await arbiter.signMessage(ethers.getBytes(message));
    await arbitration.connect(arbiter).submitRuling(disputeId, ruling, splitBps, sig);
  }

  /// Ruled, challenged for exactly the bond the ruling rests on, task settled by
  /// hand so a void is reachable. `bond` is the exact floor amount.
  async function challengedAtFloor() {
    const deadline = (await now()) + HOUR + 120;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();

    // required = max(minArbiterBond, 5% of the disputed amount). Post exactly that,
    // so the arbiter's bond and the challenge bond are the same number.
    const required = ((AMOUNT * 500n) / 10000n);
    await arbitration.connect(arbiter).postArbiterBond({ value: required });
    await ruleOn(disputeId, RULING.WorkerWins, 0);
    const needed = await arbitration.arbiterBondByDispute(disputeId);
    expect(needed).to.equal(required);

    await arbitration.connect(worker).challengeRuling(disputeId, { value: needed });
    expect(await arbitration.challengeBond(disputeId)).to.equal(needed);
    expect(await arbitration.arbiterBond()).to.equal(needed);

    return { taskId, disputeId, bond: needed };
  }

  it("voids a dispute whose challenge bond equals the arbiter bond, to zero", async function () {
    const { taskId, disputeId, bond } = await challengedAtFloor();
    expect(await arbitration.bondsHeld()).to.equal(bond * 2n);

    await escrow.connect(owner).settleDisputedTask(taskId, 10000);
    await expect(arbitration.connect(owner).voidDispute(disputeId))
      .to.changeEtherBalances([worker, arbitration], [bond, -bond]);

    // Both decrements were the same number; the result must be exactly the arbiter's
    // free bond, not a revert from an underflow.
    expect(await arbitration.bondsHeld()).to.equal(bond);
    expect(await arbitration.arbiterBond()).to.equal(bond);
    expect(await arbitration.committedBonds()).to.equal(0);
    expect(await arbitration.challengeBond(disputeId)).to.equal(0);
    expect(await balance()).to.equal(bond);

    // The whole remaining balance is the arbiter's, and it can take it.
    await arbitration.connect(arbiter).withdrawArbiterBond(bond);
    expect(await balance()).to.equal(0);
    expect(await arbitration.bondsHeld()).to.equal(0);
  });

  it("reverses an appeal at the floor without underflowing the bond ledger", async function () {
    // Same equality, on the other branch: slash = min(chBond, arbBond) = both.
    const { taskId, disputeId, bond } = await challengedAtFloor();
    await escrow.connect(owner).settleDisputedTask(taskId, 10000);

    await expect(arbitration.connect(owner).resolveAppeal(disputeId, 10000))
      .to.changeEtherBalances([worker, arbitration], [bond * 2n, -(bond * 2n)]);

    expect(await arbitration.bondsHeld()).to.equal(0);
    expect(await arbitration.arbiterBond()).to.equal(0);
    expect(await balance()).to.equal(0);
  });

  it("pays nothing a second time when a resolved appeal is followed by a void", async function () {
    const { taskId, disputeId } = await challengedAtFloor();
    await escrow.connect(owner).settleDisputedTask(taskId, 10000);
    await arbitration.connect(owner).resolveAppeal(disputeId, 10000);

    const challengerBefore = await ethers.provider.getBalance(worker.address);
    const heldBefore = await balance();
    expect(await arbitration.bondsHeld()).to.equal(0);

    const tx = await arbitration.connect(owner).voidDispute(disputeId);
    await expect(tx).to.emit(arbitration, "DisputeVoided");
    await expect(tx).to.not.emit(arbitration, "ChallengeBondReturned");

    expect(await ethers.provider.getBalance(worker.address)).to.equal(challengerBefore);
    expect(await balance()).to.equal(heldBefore);
    expect(await arbitration.bondsHeld()).to.equal(0);
  });

  it("stays solvent at every step of the sequence", async function () {
    const deadline = (await now()) + HOUR + 120;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    await expectSolvent("task created");

    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();
    await expectSolvent("dispute created");

    await arbitration.connect(client).stakeForDispute(disputeId, { value: ethers.parseEther("0.01") });
    await expectSolvent("client staked");

    const required = ((AMOUNT * 500n) / 10000n);
    await arbitration.connect(arbiter).postArbiterBond({ value: required });
    await expectSolvent("arbiter bonded");

    await ruleOn(disputeId, RULING.WorkerWins, 0);
    await expectSolvent("ruled");

    await arbitration.connect(worker).challengeRuling(disputeId, { value: required });
    await expectSolvent("challenged");

    await escrow.connect(owner).settleDisputedTask(taskId, 10000);
    await expectSolvent("task settled by hand");

    await arbitration.connect(owner).voidDispute(disputeId);
    await expectSolvent("voided");

    // And the arbiter's bond is the only money left, all of it withdrawable.
    expect(await balance()).to.equal(required);
    await arbitration.connect(arbiter).withdrawArbiterBond(required);
    expect(await balance()).to.equal(0);
    await expectSolvent("bond withdrawn");
  });
});
