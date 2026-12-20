// Deploy the two extension contracts that hold user money, behind UUPS proxies,
// on the local hardhat node. Used by the audit flow, not part of the repo's own scripts.
const hre = require("hardhat");
const { ethers, upgrades } = hre;

async function main() {
  const [deployer] = await ethers.getSigners();
  const escrow = process.env.AUDIT_ESCROW;
  const identity = process.env.AUDIT_IDENTITY;

  const Token = await ethers.getContractFactory("MockERC20");
  const token = await Token.deploy("Mock USD", "mUSD", ethers.parseEther("1000000"));
  await token.waitForDeployment();

  const MTE = await ethers.getContractFactory("MultiTokenEscrow");
  const mte = await upgrades.deployProxy(MTE, [deployer.address], { kind: "uups", unsafeAllow: ["missing-public-upgrade"] });
  await mte.waitForDeployment();

  const PTB = await ethers.getContractFactory("contracts/v5/extensions/ParallelTaskBatch.sol:ParallelTaskBatch");
  const ptb = await upgrades.deployProxy(PTB, [escrow, identity], { kind: "uups", unsafeAllow: ["missing-public-upgrade"] });
  await ptb.waitForDeployment();

  const AC = await ethers.getContractFactory("contracts/v5/extensions/AgentCollective.sol:AgentCollective");
  const ac = await upgrades.deployProxy(AC, [escrow, identity], { kind: "uups" });
  await ac.waitForDeployment();

  const GP = await ethers.getContractFactory("GrantProgram");
  const gp = await upgrades.deployProxy(GP, [], { kind: "uups" });
  await gp.waitForDeployment();

  console.log(
    "ADDRS " +
      JSON.stringify({
        token: await token.getAddress(),
        multiTokenEscrow: await mte.getAddress(),
        parallelTaskBatch: await ptb.getAddress(),
        agentCollective: await ac.getAddress(),
        grantProgram: await gp.getAddress(),
      })
  );
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
