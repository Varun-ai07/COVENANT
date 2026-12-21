const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");

/**
 * F11, the mechanical half: a single approved claim can no longer pay out the pool.
 *
 * fileClaim took any amount with no reference to the pool, so a member could claim
 * twice the balance and, once the owner approved it, payClaim would hand over the
 * whole pool (50% of a number the claimant chose). What a claim is worth - a
 * multiple of premiums, a share of the pool, the task's own amount - is a policy the
 * pool has not chosen, and that stays with the user. What this closes is the
 * unbounded number: the claim is capped at the pool balance.
 */
describe("InsurancePool — a claim cannot be larger than the pool", function () {
  const ETH = ethers.parseEther;

  let pool;
  let owner, member, other;

  beforeEach(async function () {
    [owner, member, other] = await ethers.getSigners();
    const Pool = await ethers.getContractFactory("InsurancePool");
    pool = await upgrades.deployProxy(Pool, [], { kind: "uups" });
    await pool.connect(member).joinPool({ value: ETH("0.01") });
    await pool.connect(other).joinPool({ value: ETH("0.01") });
  });

  it("refuses a claim larger than the pool, so 50% cannot be the whole pool", async function () {
    const balance = await pool.poolBalance();
    await expect(pool.connect(member).fileClaim(1, balance * 2n))
      .to.be.revertedWithCustomError(pool, "InvalidAmount");
    // Exactly the balance is allowed; 50% of it is what payClaim can pay.
    await pool.connect(member).fileClaim(1, balance);
    await pool.connect(owner).approveClaim(1);
    const before = await ethers.provider.getBalance(member.address);
    await pool.connect(owner).payClaim(1);
    const after = await ethers.provider.getBalance(member.address);
    expect(after - before).to.equal(balance / 2n);
    expect(await pool.poolBalance()).to.equal(balance - balance / 2n);
  });

  it("refuses a zero claim", async function () {
    await expect(pool.connect(member).fileClaim(1, 0)).to.be.revertedWithCustomError(pool, "InvalidAmount");
  });

  it("the reviewer's sequence: file, file, pay, pay - the second payment is refused", async function () {
    // Filing twice BEFORE either payment moves totalClaimsReceived, so the filing
    // check sees zero both times and both claims are accepted. The cap that holds
    // is at payment: the second payout would push this member's total draw past
    // what the pool holds.
    const balance = await pool.poolBalance(); // 0.02 from two members
    await pool.connect(member).fileClaim(1, balance);
    await pool.connect(member).fileClaim(2, balance);
    expect((await pool.members(member.address)).totalClaimsReceived).to.equal(0n);

    await pool.connect(owner).approveClaim(1);
    await pool.connect(owner).approveClaim(2);
    await pool.connect(owner).payClaim(1);
    expect((await pool.members(member.address)).totalClaimsReceived).to.equal(balance / 2n);
    await expect(pool.connect(owner).payClaim(2)).to.be.revertedWithCustomError(pool, "InsufficientPool");

    // Half the pool is still there for the other member, which is the point.
    expect(await pool.poolBalance()).to.equal(balance / 2n);
  });

  it("two different members can each claim the whole pool, and that is intended", async function () {
    // Pinned deliberately. The cap is per member, not per pool: both claims are
    // filed for the pool's whole balance and both are accepted, and each member is
    // paid half of it, so the pool does what a pool does and no member draws more
    // than the pool held. Anyone "fixing" this to reserve money for other members
    // is changing the coverage policy, which is the user's call, not this test's.
    const balance = await pool.poolBalance(); // 0.02 from two members
    await pool.connect(member).fileClaim(1, balance);
    await pool.connect(other).fileClaim(2, balance);
    await pool.connect(owner).approveClaim(1);
    await pool.connect(owner).approveClaim(2);

    await pool.connect(owner).payClaim(1);
    await pool.connect(owner).payClaim(2);

    expect(await pool.poolBalance()).to.equal(0n);
    expect((await pool.members(member.address)).totalClaimsReceived).to.equal(balance / 2n);
    expect((await pool.members(other.address)).totalClaimsReceived).to.equal(balance / 2n);
  });

  it("bounds a member's total draw, not one claim: two claims cannot drain the pool", async function () {
    const balance = await pool.poolBalance(); // 0.02 from two members
    await pool.connect(member).fileClaim(1, balance);
    await pool.connect(owner).approveClaim(1);
    await pool.connect(owner).payClaim(1); // pays 50% of the claim
    expect((await pool.members(member.address)).totalClaimsReceived).to.equal(balance / 2n);

    // A second claim for the pool's balance would take the rest of it.
    await expect(pool.connect(member).fileClaim(2, balance))
      .to.be.revertedWithCustomError(pool, "InvalidAmount");
  });

  it("has no member vote left to ignore", async function () {
    expect(pool.voteOnClaim).to.equal(undefined);
  });
});
