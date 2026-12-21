const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");

/**
 * F10 — a grant vote is worth what the voter had at stake when the grant was filed.
 *
 * votingPowerSnapshot was only a denominator: voteGrant weighted by deposited[msg.sender]
 * at vote time, so an applicant could file a grant for the whole treasury and then
 * deposit half of it from a second address to clear the bar it was supposed to sit
 * under - the treasury pays out, the applicant is up half the treasury. Alongside it
 * MIN_APPROVAL_VOTES was declared and never read (one address could approve) and
 * votingPeriod was settable and never read (a grant never expired, so a stale
 * snapshot could be cleared later).
 */
describe("GrantProgram — a late deposit is not a vote", function () {
  const ETH = ethers.parseEther;
  const DAY = 24 * 60 * 60;

  let grants;
  let owner, honest, applicant, ally, voter2, voter3;

  beforeEach(async function () {
    [owner, honest, applicant, ally, voter2, voter3] = await ethers.getSigners();
    const Grants = await ethers.getContractFactory("GrantProgram");
    grants = await upgrades.deployProxy(Grants, [], { kind: "uups" });
  });

  it("refuses a vote from an address that deposited after the grant was filed", async function () {
    await grants.connect(honest).deposit({ value: ETH("10") });
    await grants.connect(applicant).applyGrant(ETH("10"));
    const grantId = await grants.grantCount();

    // The attack: the applicant's second address tops up after filing and votes.
    await grants.connect(ally).deposit({ value: ETH("5") });
    await expect(grants.connect(ally).voteGrant(grantId, true))
      .to.be.revertedWithCustomError(grants, "DepositAfterFiling");
    expect((await grants.grants(grantId)).approved).to.equal(false);
  });

  it("still approves when pre-existing stake actually votes for it", async function () {
    await grants.connect(honest).deposit({ value: ETH("4") });
    await grants.connect(voter2).deposit({ value: ETH("3") });
    await grants.connect(voter3).deposit({ value: ETH("3") });
    await grants.connect(applicant).applyGrant(ETH("5"));
    const grantId = await grants.grantCount();

    await grants.connect(honest).voteGrant(grantId, true);
    await grants.connect(voter2).voteGrant(grantId, true);
    expect((await grants.grants(grantId)).approved).to.equal(false); // 2 of 3 votes
    await grants.connect(voter3).voteGrant(grantId, true);
    expect((await grants.grants(grantId)).approved).to.equal(true);
  });

  it("needs three distinct approving addresses, not one large one", async function () {
    await grants.connect(honest).deposit({ value: ETH("1") });
    await grants.connect(voter2).deposit({ value: ETH("1") });
    await grants.connect(voter3).deposit({ value: ETH("1") });
    await grants.connect(applicant).applyGrant(ETH("1"));
    const grantId = await grants.grantCount();

    // One address holding more than half the filing-time power is still one vote.
    await grants.connect(owner).deposit({ value: ETH("10") });
    await expect(grants.connect(owner).voteGrant(grantId, true))
      .to.be.revertedWithCustomError(grants, "DepositAfterFiling");

    await grants.connect(honest).voteGrant(grantId, true);
    expect((await grants.grants(grantId)).approved).to.equal(false);
    expect((await grants.grants(grantId)).approvals).to.equal(1);
  });

  it("closes voting when the voting period ends, so a stale snapshot cannot be cleared later", async function () {
    await grants.connect(honest).deposit({ value: ETH("2") });
    await grants.connect(voter2).deposit({ value: ETH("2") });
    await grants.connect(applicant).applyGrant(ETH("1"));
    const grantId = await grants.grantCount();

    await grants.connect(owner).setVotingPeriod(DAY);
    await network.provider.send("evm_increaseTime", [DAY + 1]);
    await network.provider.send("evm_mine", []);
    await expect(grants.connect(honest).voteGrant(grantId, true))
      .to.be.revertedWithCustomError(grants, "GrantVotingClosed");
  });
});
