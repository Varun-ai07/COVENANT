// Deploy the contracts the tool-layer fixes touch, on a local chain.
const hre = require("hardhat");
const { ethers, upgrades } = hre;
const fs = require("fs");

async function main() {
  const [deployer] = await ethers.getSigners();
  const out = { deployer: deployer.address };

  const Identity = await ethers.getContractFactory("contracts/v5/core/CovenantIdentity.sol:CovenantIdentity");
  const identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), deployer.address], { kind: "uups" });
  await identity.waitForDeployment();
  out.CovenantIdentity = await identity.getAddress();

  const Escrow = await ethers.getContractFactory("contracts/v5/core/CovenantEscrow.sol:CovenantEscrow");
  const escrow = await upgrades.deployProxy(Escrow, [out.CovenantIdentity], { kind: "uups" });
  await escrow.waitForDeployment();
  out.CovenantEscrow = await escrow.getAddress();

  const Batch = await ethers.getContractFactory("contracts/v5/extensions/ParallelTaskBatch.sol:ParallelTaskBatch");
  const batch = await upgrades.deployProxy(Batch, [out.CovenantEscrow, deployer.address], { kind: "uups" });
  await batch.waitForDeployment();
  out.ParallelTaskBatch = await batch.getAddress();

  const Multi = await ethers.getContractFactory("contracts/v5/extensions/MultiTokenEscrow.sol:MultiTokenEscrow");
  const multi = await upgrades.deployProxy(Multi, [deployer.address], { kind: "uups" });
  await multi.waitForDeployment();
  out.MultiTokenEscrow = await multi.getAddress();

  const Collective = await ethers.getContractFactory("contracts/v5/extensions/AgentCollective.sol:AgentCollective");
  const collective = await upgrades.deployProxy(Collective, [out.CovenantEscrow, deployer.address], { kind: "uups" });
  await collective.waitForDeployment();
  out.AgentCollective = await collective.getAddress();

  const Insurance = await ethers.getContractFactory("contracts/v5/extensions/InsurancePool.sol:InsurancePool");
  const insurance = await upgrades.deployProxy(Insurance, [], { kind: "uups" });
  await insurance.waitForDeployment();
  out.InsurancePool = await insurance.getAddress();

  const Token = await ethers.getContractFactory("MockERC20");
  const token = await Token.deploy("USD Coin", "USDC", 10n ** 24n);
  await token.waitForDeployment();
  out.Token = await token.getAddress();

  const setTx = await multi.setAcceptedToken(out.Token, true);
  await setTx.wait();
  out.setAcceptedTokenHash = setTx.hash;

  fs.writeFileSync("/tmp/addrs.json", JSON.stringify(out, null, 2));
  console.log("ADDRESSES " + JSON.stringify(out));
}
main().catch((e) => { console.error(e); process.exit(1); });
