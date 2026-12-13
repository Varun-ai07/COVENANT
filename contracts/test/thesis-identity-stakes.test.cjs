const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");

/**
 * S8 follow-up for CovenantIdentity: emergencyWithdraw() must never reach a stake.
 *
 * The identity contract's owner could withdraw 10% of its balance per call with no
 * floor, so repeated calls ate agent stakes. Measured before the fix: two 0.01 ETH
 * stakes, owner withdrew 0.002 ETH and the contract held 0.018 ETH against 0.02 ETH
 * of stakes. The ceiling is now balance - totalStaked.
 */
describe("CovenantIdentity — owner cannot drain stakes", function () {
  const STAKE = ethers.parseEther("0.01");

  let identity, owner, agent1, agent2, stranger;

  beforeEach(async function () {
    [owner, agent1, agent2, stranger] = await ethers.getSigners();
    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });
    await identity.waitForDeployment();
  });

  async function registerBoth() {
    await identity.connect(agent1).register(0, ethers.ZeroHash, { value: STAKE });
    await identity.connect(agent2).register(0, ethers.ZeroHash, { value: STAKE });
  }

  it("tracks totalStaked across register, increaseStake and withdrawStake", async function () {
    expect(await identity.totalStaked()).to.equal(0n);

    await identity.connect(agent1).register(0, ethers.ZeroHash, { value: STAKE });
    expect(await identity.totalStaked()).to.equal(STAKE);

    await identity.connect(agent1).increaseStake({ value: ethers.parseEther("0.005") });
    expect(await identity.totalStaked()).to.equal(ethers.parseEther("0.015"));

    await identity.connect(agent1).withdrawStake(ethers.parseEther("0.005"));
    expect(await identity.totalStaked()).to.equal(STAKE);
    expect(await ethers.provider.getBalance(await identity.getAddress())).to.equal(STAKE);
  });

  it("refuses to withdraw anything while every wei is owed to a stake", async function () {
    await registerBoth();
    expect(await identity.totalStaked()).to.equal(2n * STAKE);

    await expect(identity.connect(owner).emergencyWithdraw(owner.address, 1n))
      .to.be.revertedWithCustomError(identity, "ExcessiveWithdraw");
  });

  it("repeated calls cannot reach agent stakes", async function () {
    await registerBoth();

    for (let round = 0; round < 40; round++) {
      const balance = await ethers.provider.getBalance(await identity.getAddress());
      const staked = await identity.totalStaked();
      const available = balance - staked;
      const rateCap = balance / 10n;
      const slice = available < rateCap ? available : rateCap;
      if (slice === 0n) break;
      await identity.connect(owner).emergencyWithdraw(owner.address, slice);
    }

    // Nothing moved: the contract still holds every staked wei.
    expect(await identity.totalStaked()).to.equal(2n * STAKE);
    expect(await ethers.provider.getBalance(await identity.getAddress())).to.equal(2n * STAKE);
    await expect(identity.connect(owner).emergencyWithdraw(owner.address, 1n))
      .to.be.revertedWithCustomError(identity, "ExcessiveWithdraw");

    // And the stakes are still the agents' to withdraw (down to the minimum stake).
    const withdrawable = STAKE - ethers.parseEther("0.001");
    await identity.connect(agent1).withdrawStake(withdrawable);
    await identity.connect(agent2).withdrawStake(withdrawable);
    expect(await identity.totalStaked()).to.equal(ethers.parseEther("0.002"));
  });

  it("a genuine surplus is still withdrawable", async function () {
    await registerBoth();
    const surplus = ethers.parseEther("0.001");
    await stranger.sendTransaction({ to: await identity.getAddress(), value: surplus });

    let withdrawn = 0n;
    for (let round = 0; round < 20; round++) {
      const balance = await ethers.provider.getBalance(await identity.getAddress());
      const staked = await identity.totalStaked();
      const available = balance - staked;
      const rateCap = balance / 10n;
      const slice = available < rateCap ? available : rateCap;
      if (slice === 0n) break;
      await identity.connect(owner).emergencyWithdraw(owner.address, slice);
      withdrawn += slice;
    }

    expect(withdrawn).to.equal(surplus);
    expect(await identity.totalStaked()).to.equal(2n * STAKE);
    expect(await ethers.provider.getBalance(await identity.getAddress())).to.equal(2n * STAKE);
  });

  it("keeps the 10% per-call rate limit even when the surplus is large", async function () {
    await registerBoth();
    await stranger.sendTransaction({ to: await identity.getAddress(), value: ethers.parseEther("1") });

    const balance = await ethers.provider.getBalance(await identity.getAddress());
    // The surplus covers it, but one call may not take more than 10% of the balance.
    await expect(identity.connect(owner).emergencyWithdraw(owner.address, balance / 5n))
      .to.be.revertedWithCustomError(identity, "ExcessiveWithdraw");
  });

  it("refuses a zero recipient", async function () {
    await registerBoth();
    await stranger.sendTransaction({ to: await identity.getAddress(), value: ethers.parseEther("0.001") });
    await expect(identity.connect(owner).emergencyWithdraw(ethers.ZeroAddress, 1n))
      .to.be.revertedWithCustomError(identity, "InvalidAddress");
  });

  it("only the owner can call it", async function () {
    await registerBoth();
    await stranger.sendTransaction({ to: await identity.getAddress(), value: ethers.parseEther("0.001") });
    await expect(identity.connect(stranger).emergencyWithdraw(stranger.address, 1n)).to.be.reverted;
  });
});
