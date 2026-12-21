const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");

/**
 * F9 — a reclaim returns members' money, so it has to return it to the counter
 * that keeps it out of the owner's hands.
 *
 * launchCollectiveTask debits totalHeld when it funds the escrow task. A reclaim
 * used to credit each member's contribution and never add the money back to
 * totalHeld, so emergencyWithdraw (surplus = balance - totalHeld) saw the whole
 * returned amount as surplus. Two members of 1 ETH each could have their 2 ETH
 * withdrawn by the owner, 10% per call.
 */
describe("AgentCollective — a reclaimed task is held money again", function () {
  const HOUR = 60 * 60;
  const ETH = ethers.parseEther;

  let escrow, collective;
  let owner, creator, memberA, memberB, worker;

  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
  const pass = async (s) => {
    await network.provider.send("evm_increaseTime", [s]);
    await network.provider.send("evm_mine", []);
  };

  beforeEach(async function () {
    [owner, creator, memberA, memberB, worker] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    const identity = await upgrades.deployProxy(Identity, [ETH("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });

    const Registry = await ethers.getContractFactory("MockAgentRegistry");
    const registry = await Registry.deploy();

    const Collective = await ethers.getContractFactory("AgentCollective");
    collective = await upgrades.deployProxy(
      Collective,
      [await escrow.getAddress(), await registry.getAddress()],
      { kind: "uups" }
    );
  });

  async function collectiveWith(members, contributions, payment) {
    await collective.connect(creator).createCollective(ETH("0.5"), 8);
    const id = await collective.collectiveCounter();
    for (let i = 0; i < members.length; i++) {
      await collective.connect(members[i]).joinCollective(id, { value: contributions[i] });
    }
    await collective
      .connect(creator)
      .launchCollectiveTask(id, worker.address, payment, (await now()) + 2 * HOUR, ethers.ZeroHash);
    return id;
  }

  it("does not turn a reclaimed 2 ETH into owner surplus, and pays each member back exactly once", async function () {
    const id = await collectiveWith([memberA, memberB], [ETH("1"), ETH("1")], ETH("2"));
    expect(await collective.totalHeld()).to.equal(0n); // committed to the task

    await pass(3 * HOUR);
    await collective.reclaimExpiredTask(id);

    // The money is back inside the contract, and it is members' money again.
    expect(await ethers.provider.getBalance(await collective.getAddress())).to.equal(ETH("2"));
    expect(await collective.totalHeld()).to.equal(ETH("2"));

    // The owner's only reachable money is surplus, and there is none.
    await expect(
      collective.connect(owner).emergencyWithdraw(owner.address, ETH("0.1"))
    ).to.be.revertedWithCustomError(collective, "NotEnoughFunds");

    // The member-side surface a tool needs: what is refundable, before any refund.
    const view = await collective.refundableOf(id, memberA.address);
    expect(view.contributed).to.equal(ETH("1"));
    expect(view.committed).to.equal(0n);
    expect(view.refundable).to.equal(ETH("1"));

    // Each member can take back exactly what they put in, and the contract empties.
    await collective.connect(memberA).refundMember(id);
    expect(await collective.totalHeld()).to.equal(ETH("1"));
    await collective.connect(memberB).refundMember(id);
    expect(await collective.totalHeld()).to.equal(0n);
    expect(await ethers.provider.getBalance(await collective.getAddress())).to.equal(0n);
  });

  it("returns the uncommitted part of a contribution too, without double-counting it", async function () {
    // 1.5 ETH each, a 2 ETH task: 1 ETH each is committed and 0.5 each is free.
    const id = await collectiveWith([memberA, memberB], [ETH("1.5"), ETH("1.5")], ETH("2"));
    expect(await collective.totalHeld()).to.equal(ETH("1"));

    await pass(3 * HOUR);
    await collective.reclaimExpiredTask(id);
    expect(await collective.totalHeld()).to.equal(ETH("3"));

    // While the task was open, only the uncommitted 0.5 was refundable.
    const midView = await collective.refundableOf(id, memberA.address);
    expect(midView.refundable).to.equal(ETH("1.5"));

    // A member's whole contribution is theirs again: 1.5, not 2.5.
    await collective.connect(memberA).refundMember(id);
    expect(await collective.totalHeld()).to.equal(ETH("1.5"));
    await collective.connect(memberB).refundMember(id);
    expect(await collective.totalHeld()).to.equal(0n);
    expect(await ethers.provider.getBalance(await collective.getAddress())).to.equal(0n);
  });

  it("still lets the owner take real surplus, so the brake is not a freeze", async function () {
    // A donation with no collective behind it is surplus, and the 10% rate applies.
    await memberA.sendTransaction({ to: await collective.getAddress(), value: ETH("0.5") });
    await collective.connect(owner).emergencyWithdraw(owner.address, ETH("0.05"));
    expect(await ethers.provider.getBalance(await collective.getAddress())).to.equal(ETH("0.45"));
  });
});
