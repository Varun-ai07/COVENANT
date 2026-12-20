// Deploy a fresh, fully wired set of V5 proxies, including the extensions that
// hold user money. Refuses to run without an explicit VERIFIER_ADDRESS: a deploy
// that silently makes the deployer key the verdict signer is how a test key ends
// up able to release escrow.
//
//   VERIFIER_ADDRESS=0x... npx hardhat run scripts/deploy-full.cjs --network baseSepolia
//
// Writes contracts/v5/deployed-addresses.<network>.json and prints the addresses,
// the total gas used, and the verify commands for Basescan.
const hre = require("hardhat");
const { ethers, upgrades, network } = hre;
const fs = require("fs");
const path = require("path");

const CORE = [
  ["CovenantIdentity", (d) => [ethers.parseEther("0.001"), d]],
  ["CovenantEscrow", (d, a) => [a.CovenantIdentity]],
  ["CovenantSettlement", (d, a) => [a.CovenantIdentity]],
  ["CovenantArbitration", (d, a) => [a.CovenantEscrow, a.__arbiter]],
  ["CovenantAttestation", () => []],
  ["CovenantGovernance", (d) => [d, d, 1000]],
  ["TrainingMarketplace", (d) => [d]],
  ["GrantProgram", () => []],
  ["InsurancePool", () => []],
  ["RevisionManager", () => []],
];

// Fully qualified: the repo also carries V4 copies of these three names, and
// hardhat refuses to pick one by bare name.
const EXTENSIONS = [
  ["contracts/v5/extensions/MultiTokenEscrow.sol:MultiTokenEscrow", (d) => [d]],
  ["contracts/v5/extensions/ParallelTaskBatch.sol:ParallelTaskBatch", (d, a) => [a.CovenantEscrow, a.CovenantIdentity]],
  ["contracts/v5/extensions/AgentCollective.sol:AgentCollective", (d, a) => [a.CovenantEscrow, a.CovenantIdentity]],
];

async function main() {
  const verifier = process.env.VERIFIER_ADDRESS;
  if (!verifier || !ethers.isAddress(verifier)) {
    throw new Error(
      "VERIFIER_ADDRESS must be set to the address whose EIP-712 signature releases escrow. " +
        "Refusing to fall back to the deployer: that key would be able to release any task."
    );
  }
  const arbiter = process.env.ARBITER_ADDRESS;
  if (!arbiter || !ethers.isAddress(arbiter)) {
    throw new Error(
      "ARBITER_ADDRESS must be set to the address that rules disputes. Refusing to fall back " +
        "to the deployer: one key that owns every proxy and also rules its disputes is not a design."
    );
  }

  const [deployer] = await ethers.getSigners();
  const startBalance = await ethers.provider.getBalance(deployer.address);
  console.log(`network ${network.name}  deployer ${deployer.address}`);
  console.log(`balance ${ethers.formatEther(startBalance)} ETH  verifier ${verifier}`);

  const addresses = {};
  addresses.__arbiter = arbiter;
  let gasUsed = 0n;

  const deploy = async (qualified, args) => {
    const name = qualified.includes(":") ? qualified.split(":")[1] : qualified;
    const factory = await ethers.getContractFactory(qualified);
    const proxy = await upgrades.deployProxy(factory, args, { kind: "uups" });
    await proxy.waitForDeployment();
    const receipt = await proxy.deploymentTransaction().wait();
    gasUsed += receipt.gasUsed;
    addresses[name] = await proxy.getAddress();
    console.log(`  ${name.padEnd(22)} ${addresses[name]}  gas ${receipt.gasUsed}`);
    return proxy;
  };

  console.log("\ncore");
  for (const [name, args] of CORE) await deploy(name, args(deployer.address, addresses));

  console.log("\nextensions");
  for (const [name, args] of EXTENSIONS) await deploy(name, args(deployer.address, addresses));

  console.log("\nwiring");
  const escrow = await ethers.getContractAt("CovenantEscrow", addresses.CovenantEscrow);
  const identity = await ethers.getContractAt("CovenantIdentity", addresses.CovenantIdentity);
  const steps = [
    ["escrow.setAuthorizedSettlement", () => escrow.setAuthorizedSettlement(addresses.CovenantSettlement)],
    ["escrow.setAuthorizedArbitration", () => escrow.setAuthorizedArbitration(addresses.CovenantArbitration)],
    ["escrow.setVerifier", () => escrow.setVerifier(verifier)],
    ["identity.setReputationAuthority", () => identity.setReputationAuthority(addresses.CovenantEscrow)],
  ];
  for (const [label, send] of steps) {
    const tx = await send();
    const rc = await tx.wait();
    gasUsed += rc.gasUsed;
    console.log(`  ${label.padEnd(32)} ${tx.hash}  gas ${rc.gasUsed}`);
  }

  // The initializer already set the arbiter; this keeps the wiring explicit and
  // repairs a proxy that was deployed with a different one.
  const arbitration = await ethers.getContractAt("CovenantArbitration", addresses.CovenantArbitration);
  if ((await arbitration.arbiter()).toLowerCase() !== arbiter.toLowerCase()) {
    const tx = await arbitration.setArbiter(arbiter);
    const rc = await tx.wait();
    gasUsed += rc.gasUsed;
    console.log(`  ${"arbitration.setArbiter".padEnd(32)} ${tx.hash}  gas ${rc.gasUsed}`);
  }

  // Fail closed: a deploy whose wiring is wrong looks healthy and pays nobody.
  const checks = [
    ["escrow.verifier", await escrow.verifier(), verifier],
    ["escrow.authorizedArbitration", await escrow.authorizedArbitration(), addresses.CovenantArbitration],
    ["escrow.authorizedSettlement", await escrow.authorizedSettlement(), addresses.CovenantSettlement],
    ["identity.reputationAuthority", await identity.reputationAuthority(), addresses.CovenantEscrow],
    ["arbitration.arbiter", await arbitration.arbiter(), arbiter],
  ];
  for (const [label, actual, want] of checks) {
    if (String(actual).toLowerCase() !== String(want).toLowerCase()) {
      throw new Error(`wiring check failed: ${label} is ${actual}, expected ${want}`);
    }
    console.log(`  ok ${label} = ${actual}`);
  }

  const endBalance = await ethers.provider.getBalance(deployer.address);
  const spent = startBalance - endBalance;
  const deployedContracts = Object.fromEntries(Object.entries(addresses).filter(([k]) => !k.startsWith("__")));

  // Hand every proxy to the owner of record. On a real chain that is a Safe, so a
  // deployment never stays under the deployer's single key, which could otherwise
  // settle any dispute, upgrade any proxy and pause escrow on its own.
  let owner = deployer.address;
  if (process.env.OWNER_ADDRESS) {
    owner = ethers.getAddress(process.env.OWNER_ADDRESS);
    if (owner.toLowerCase() !== deployer.address.toLowerCase()) {
      const ownable = ["function owner() view returns (address)", "function transferOwnership(address)"];
      for (const [name, address] of Object.entries(deployedContracts)) {
        const c = new ethers.Contract(address, ownable, deployer);
        const tx = await c.transferOwnership(owner);
        const rc = await tx.wait();
        gasUsed += rc.gasUsed;
        console.log(`  ${("owner " + name).padEnd(32)} ${tx.hash}  gas ${rc.gasUsed}`);
      }
      for (const [name, address] of Object.entries(deployedContracts)) {
        const actual = await new ethers.Contract(address, ownable, deployer).owner();
        if (actual.toLowerCase() !== owner.toLowerCase()) {
          throw new Error(`ownership handover failed: ${name} owner is ${actual}, expected ${owner}`);
        }
        console.log(`  ok owner.${name} = ${actual}`);
      }
    }
  }
  const record = {
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    deployer: deployer.address,
    owner,
    verifier,
    deployedAt: new Date().toISOString(),
    deploymentType: "UUPS Proxy",
    contracts: deployedContracts,
    authorities: {
      owner,
      verifier,
      arbiter,
      reputationAuthority: addresses.CovenantEscrow,
      authorizedArbitration: addresses.CovenantArbitration,
      authorizedSettlement: addresses.CovenantSettlement,
      verificationThreshold: Number(await escrow.verificationThreshold()),
    },
    gasUsed: gasUsed.toString(),
    ethSpent: ethers.formatEther(spent),
  };

  const file = path.join(__dirname, "..", "v5", `deployed-addresses.${network.name}.json`);
  fs.writeFileSync(file, JSON.stringify(record, null, 2));
  console.log(`\nwrote ${file}`);
  console.log(`total gas ${gasUsed}, spent ${record.ethSpent} ETH`);
  console.log("DEPLOYED " + JSON.stringify(record));

  if (process.env.BASESCAN_API_KEY && network.name !== "localhost" && network.name !== "hardhat") {
    console.log("\nverifying source");
    for (const [name, address] of Object.entries(deployedContracts)) {
      try {
        const impl = await upgrades.erc1967.getImplementationAddress(address);
        await hre.run("verify:verify", { address: impl });
        console.log(`  verified ${name} impl ${impl}`);
      } catch (e) {
        console.log(`  verify ${name} failed: ${(e.message || "").split("\n")[0]}`);
      }
    }
  } else {
    console.log("\nBASESCAN_API_KEY unset or local network: source not verified");
  }
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
