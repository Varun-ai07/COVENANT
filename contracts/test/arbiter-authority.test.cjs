const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { attestationArgs } = require("./helpers/attestation.cjs");

/**
 * The arbiter authority property: a ruling is a proposal the arbiter pays for,
 * not a payout, and either party can freeze it and have it reviewed.
 *
 * These are the cases the reproduction in scripts/audit-arbiter-bond.cjs shows
 * before and after the change, moved here so CI protects them on every branch.
 */

const DAY = 24 * 60 * 60;
const HOUR = 60 * 60;
const AMOUNT = ethers.parseEther("0.5");
const MIN_STAKE = ethers.parseEther("0.001");
const BOND = ethers.parseEther("0.2");
const RULING = { None: 0, ClientWins: 1, WorkerWins: 2, Split: 3 };

describe("CovenantArbitration — bonded arbiter and the challenge window", function () {
  let identity, escrow, arbitration;
  let owner, client, worker, verifier, arbiter, stranger;

  beforeEach(async function () {
    [owner, client, worker, verifier, arbiter, stranger] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [MIN_STAKE, owner.address], { kind: "uups" });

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

  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
  const pass = async (seconds) => {
    await network.provider.send("evm_increaseTime", [seconds]);
    await network.provider.send("evm_mine", []);
  };

  async function disputedTask() {
    const deadline = (await now()) + HOUR + 120;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();
    return { taskId, disputeId };
  }

  async function signRuling(disputeId, ruling, splitBps) {
    const { chainId } = await ethers.provider.getNetwork();
    const message = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, ruling, splitBps, chainId, await arbitration.getAddress()]
    );
    return arbiter.signMessage(ethers.getBytes(message));
  }

  const rule = async (disputeId, ruling, splitBps) =>
    arbitration.connect(arbiter).submitRuling(disputeId, ruling, splitBps, await signRuling(disputeId, ruling, splitBps));

  it("an unbonded arbiter cannot rule at all", async function () {
    const { disputeId } = await disputedTask();
    await expect(rule(disputeId, RULING.WorkerWins, 0))
      .to.be.revertedWithCustomError(arbitration, "ArbiterNotBonded");
  });

  it("R1 — a rogue ruling does not pay, a challenge freezes it, the appeal reverses it and the arbiter pays", async function () {
    const { taskId, disputeId } = await disputedTask();
    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });

    // The rogue ruling: everything to the worker, and the client gets nothing.
    await rule(disputeId, RULING.WorkerWins, 0);
    expect((await arbitration.getDispute(disputeId)).ruling).to.equal(RULING.WorkerWins);

    // Nothing pays while the window is open, even though the ruling exists.
    await expect(arbitration.connect(stranger).settleDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "RulingDelayNotPassed");
    expect((await escrow.getTask(taskId)).status).to.equal(4n); // still Disputed
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(AMOUNT);

    // The losing party freezes it by matching the bond.
    const required = await arbitration.arbiterBondByDispute(disputeId);
    await expect(
      arbitration.connect(worker).challengeRuling(disputeId, { value: required - 1n })
    ).to.be.revertedWithCustomError(arbitration, "BondTooSmall");
    await arbitration.connect(worker).challengeRuling(disputeId, { value: required });
    await expect(arbitration.connect(stranger).settleDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "ChallengePending");

    // The appeal court reverses it: the client wins, not the worker. The
    // challenger pays no gas here, so its balance change is exactly what the
    // appeal paid it: its own bond back plus the arbiter's penalty. With equal
    // bonds that used to be zero, and this is the case the live run caught.
    const bondBefore = await arbitration.arbiterBond();
    const challengerBefore = await ethers.provider.getBalance(worker.address);
    await arbitration.connect(owner).resolveAppeal(disputeId, 10000);
    const challengerGain = (await ethers.provider.getBalance(worker.address)) - challengerBefore;
    // Equal bonds: the challenger gets its bond plus the arbiter's whole bond back.
    expect(challengerGain).to.equal(required * 2n);
    // The contract keeps only what it still owes the arbiter, and nothing else.
    const remaining = await arbitration.arbiterBond();
    expect(await arbitration.bondsHeld()).to.equal(remaining);
    expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(remaining);
    expect(await arbitration.finalClientBps(disputeId)).to.equal(10000n);
    expect(await arbitration.arbiterBond()).to.be.lessThan(bondBefore);

    // The reversed ruling pays the escrow's money to the client after the delay.
    await pass(3 * DAY + 10);
    const clientBefore = await ethers.provider.getBalance(client.address);
    await arbitration.connect(stranger).settleDispute(disputeId);
    const task = await escrow.getTask(taskId);
    expect(task.status).to.equal(8n); // Settled
    expect(await ethers.provider.getBalance(client.address)).to.be.greaterThan(clientBefore);
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
  });

  // The shape that only the live run tested: a challenge bond larger than the
  // arbiter's bond. The challenger must get its whole bond back plus the
  // arbiter's bond, and the contract must retain nothing in either shape.
  it("R4 — a challenge larger than the arbiter bond is refunded in full plus the bond", async function () {
    const { disputeId } = await disputedTask();
    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    await rule(disputeId, RULING.WorkerWins, 0);
    const required = await arbitration.arbiterBondByDispute(disputeId);
    const challenge = required * 2n;
    await arbitration.connect(worker).challengeRuling(disputeId, { value: challenge });

    const before = await ethers.provider.getBalance(worker.address);
    const arbiterBefore = await arbitration.arbiterBond();
    await arbitration.connect(owner).resolveAppeal(disputeId, 10000);
    const gain = (await ethers.provider.getBalance(worker.address)) - before;

    expect(gain).to.equal(challenge + required); // its bond back, plus the arbiter's
    expect(await arbitration.arbiterBond()).to.equal(arbiterBefore - required);
    expect(await arbitration.bondsHeld()).to.equal(arbiterBefore - required);
    expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(arbiterBefore - required);
  });

  // The third shape: an arbiter bond larger than the challenge the party offers.
  // The contract refuses that at challenge time, not at resolve time, so the test
  // has to prove the refusal where it happens and name the shortfall.
  it("R5 — a challenge bond smaller than the arbiter's is refused at challenge time", async function () {
    const { disputeId } = await disputedTask();
    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    await rule(disputeId, RULING.WorkerWins, 0);
    const required = await arbitration.arbiterBondByDispute(disputeId);
    expect(required).to.be.greaterThan(0n);

    await expect(arbitration.connect(worker).challengeRuling(disputeId, { value: required - 1n }))
      .to.be.revertedWithCustomError(arbitration, "BondTooSmall");
    expect(await arbitration.challengeOpen(disputeId)).to.equal(false);
    // And the exact bond is enough, so the boundary is the bond and not more.
    await arbitration.connect(worker).challengeRuling(disputeId, { value: required });
    expect(await arbitration.challengeOpen(disputeId)).to.equal(true);
  });

  it("R2 — an unchallenged ruling pays, but only after the delay", async function () {
    const { taskId, disputeId } = await disputedTask();
    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    await rule(disputeId, RULING.WorkerWins, 0);

    await expect(arbitration.connect(stranger).settleDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "RulingDelayNotPassed");
    await pass(3 * DAY - 60);
    await expect(arbitration.connect(stranger).settleDispute(disputeId))
      .to.be.revertedWithCustomError(arbitration, "RulingDelayNotPassed");

    await pass(120);
    await arbitration.connect(stranger).settleDispute(disputeId);
    expect((await escrow.getTask(taskId)).status).to.equal(8n);
    // The worker it favoured got the escrow, which is the ruling it was given.
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0n);
  });

  it("R3 — a challenge the appeal rejects costs the challenger its bond", async function () {
    const { disputeId } = await disputedTask();
    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    await rule(disputeId, RULING.WorkerWins, 0);

    const required = await arbitration.arbiterBondByDispute(disputeId);
    await arbitration.connect(client).challengeRuling(disputeId, { value: required });

    // The appeal agrees with the ruling, so the challenge bond pays the other party.
    const workerBefore = await ethers.provider.getBalance(worker.address);
    await arbitration.connect(owner).resolveAppeal(disputeId, 0);
    expect(await ethers.provider.getBalance(worker.address)).to.equal(workerBefore + required);
    expect(await arbitration.challengeBond(disputeId)).to.equal(0n);
  });

  it("a challenge after the window is closed, and from a non-party, is refused", async function () {
    const { disputeId } = await disputedTask();
    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    await rule(disputeId, RULING.WorkerWins, 0);
    const required = await arbitration.arbiterBondByDispute(disputeId);

    await expect(arbitration.connect(stranger).challengeRuling(disputeId, { value: required }))
      .to.be.revertedWithCustomError(arbitration, "NotParty");

    await pass(3 * DAY + 10);
    await expect(arbitration.connect(worker).challengeRuling(disputeId, { value: required }))
      .to.be.revertedWithCustomError(arbitration, "ChallengeWindowClosed");
  });

  it("the owner cannot reach bond money through emergencyWithdraw", async function () {
    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });
    await expect(arbitration.connect(owner).emergencyWithdraw(owner.address, 1n))
      .to.be.revertedWithCustomError(arbitration, "ExcessiveWithdraw");
  });

  it("only the arbiter may post or withdraw a bond, and only uncommitted bond comes back", async function () {
    await expect(arbitration.connect(stranger).postArbiterBond({ value: BOND }))
      .to.be.revertedWithCustomError(arbitration, "NotArbiter");
    await arbitration.connect(arbiter).postArbiterBond({ value: BOND });

    const { disputeId } = await disputedTask();
    await rule(disputeId, RULING.Split, 5000);
    const committed = await arbitration.committedBonds();
    expect(committed).to.be.greaterThan(0n);
    await expect(arbitration.connect(arbiter).withdrawArbiterBond(BOND))
      .to.be.revertedWithCustomError(arbitration, "ExcessiveBondWithdraw");
    await arbitration.connect(arbiter).withdrawArbiterBond(BOND - committed);
    expect(await arbitration.arbiterBond()).to.equal(committed);
  });
});
