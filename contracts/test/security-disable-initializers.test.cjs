const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * S10 regression: the implementation contracts behind the proxies must not be
 * initializable. Anyone can call initialize() on an implementation address
 * directly, and without _disableInitializers() that attacker becomes its owner.
 */
describe("Upgradeable implementations cannot be initialized", function () {
  const cases = [
    { name: "CovenantEscrow", args: (o) => [o] },
    { name: "CovenantIdentity", args: (o, oracle) => [ethers.parseEther("0.001"), oracle] },
    { name: "TrainingMarketplace", args: (o) => [o] },
    { name: "InsurancePool", args: () => [] },
    { name: "RevisionManager", args: () => [] },
  ];

  for (const c of cases) {
    it(`${c.name}: initialize() on the bare implementation reverts`, async function () {
      const [owner, , oracle] = await ethers.getSigners();
      const Factory = await ethers.getContractFactory(c.name);
      const impl = await Factory.deploy();
      await impl.waitForDeployment();

      // OZ 4.9 reverts with its own initializer guard; the point is that the
      // call cannot succeed and cannot take ownership of the implementation.
      await expect(impl.initialize(...c.args(owner.address, oracle.address))).to.be.reverted;
    });
  }
});
