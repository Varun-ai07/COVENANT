/**
 * Put the bonded-arbiter code behind the live arbitration proxy, and set its
 * parameters in the same Safe transaction so the proxy never runs the new code
 * with the old defaults.
 *
 * The deployer can no longer upgrade: the Safe owns the proxy. So this deploys the
 * implementation with the deployer (gas only), then executes one Safe transaction
 * carrying all three calls, signed by two of the three signers.
 *
 * Keys are read from /tmp/keys and never printed.
 */
const { ethers, upgrades, artifacts } = require("hardhat");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { assertUpgradeSafe } = require("./lib/validate-upgrade.cjs");

const RPC = process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";
const SAFE = "0xfC321C45B9705F87e4079C9F40c6D0122A2E20CF";
const ARBITRATION = "0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e";
// The design default is 3 days; this deployment runs 1 day so a live payout leg
// can be closed without waiting three days of chain time. The parameter is
// owner-settable precisely so it can be tuned per deployment.
const RULING_DELAY = 24 * 60 * 60;
const MIN_ARBITER_BOND = ethers.parseEther("0.0005");
const ARBITER_BOND_BPS = 500; // 5% of the disputed amount

const key = (n) => readFileSync(`/tmp/keys/${n}.key`, "utf8").trim();
const explorer = (h) => `https://sepolia.basescan.org/tx/${h}`;

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);

  // 0. Storage safety first, and before any key is touched: the arbitration proxy
  //    was deployed outside the plugin, so the check imports it from chain rather
  //    than failing with a registration error that looks like a refusal.
  await assertUpgradeSafe(ARBITRATION, "CovenantArbitration");
  if (process.env.ONLY_PREFLIGHT === "1") {
    console.log("PREFLIGHT only: nothing deployed, nothing sent.");
    return;
  }

  const deployer = new ethers.Wallet(key("deployer"), provider);
  const signers = ["s1", "s2"].map((n) => new ethers.Wallet(key(n), provider));

  // 1. Deploy the implementation. The proxy still points at the old one.
  const Impl = await ethers.getContractFactory("CovenantArbitration", deployer);
  const impl = await Impl.deploy();
  await impl.waitForDeployment();
  const implAddr = await impl.getAddress();
  console.log(`IMPL\t${implAddr}\t${impl.deploymentTransaction().hash}\t${explorer(impl.deploymentTransaction().hash)}`);

  // 2. One Safe transaction: upgrade, then the three parameters.
  const iface = new ethers.Interface((await artifacts.readArtifact("CovenantArbitration")).abi);
  const calls = [
    { to: ARBITRATION, value: "0", data: iface.encodeFunctionData("upgradeToAndCall", [implAddr, "0x"]) },
    { to: ARBITRATION, value: "0", data: iface.encodeFunctionData("setRulingDelay", [RULING_DELAY]) },
    { to: ARBITRATION, value: "0", data: iface.encodeFunctionData("setArbiterBondParams", [MIN_ARBITER_BOND, ARBITER_BOND_BPS]) },
  ];

  const Safe = require("@safe-global/protocol-kit").default;
  const safe1 = await Safe.init({ provider: RPC, signer: signers[0].privateKey, safeAddress: SAFE });
  let tx = await safe1.createTransaction({ transactions: calls });
  tx = await safe1.signTransaction(tx);
  const safe2 = await Safe.init({ provider: RPC, signer: signers[1].privateKey, safeAddress: SAFE });
  tx = await safe2.signTransaction(tx);
  const result = await safe1.executeTransaction(tx);
  const receipt = await result.transactionResponse.wait();
  console.log(`SAFE-TX\tupgrade+params\t${receipt.hash}\t${explorer(receipt.hash)}\tgas ${receipt.gasUsed}\tstatus ${receipt.status}`);
  if (receipt.status !== 1 && receipt.status !== "success") throw new Error("the Safe transaction reverted");

  // 3. Read everything back.
  const arb = new ethers.Contract(
    ARBITRATION,
    [
      "function owner() view returns (address)",
      "function arbiter() view returns (address)",
      "function rulingDelay() view returns (uint256)",
      "function minArbiterBond() view returns (uint256)",
      "function arbiterBondBps() view returns (uint256)",
      "function arbiterBond() view returns (uint256)",
    ],
    provider
  );
  const implSlot = await provider.getStorage(ARBITRATION, "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc");
  const liveImpl = ethers.getAddress("0x" + implSlot.slice(26));
  console.log(`READ\timplementation\t${liveImpl}\tmatch ${liveImpl === implAddr}`);
  console.log(`READ\towner\t${await arb.owner()}\t${(await arb.owner()) === SAFE ? "is the Safe" : "NOT the Safe"}`);
  console.log(`READ\tarbiter\t${await arb.arbiter()}`);
  console.log(`READ\trulingDelay\t${await arb.rulingDelay()}\texpected ${RULING_DELAY}`);
  console.log(`READ\tminArbiterBond\t${ethers.formatEther(await arb.minArbiterBond())}\texpected ${ethers.formatEther(MIN_ARBITER_BOND)}`);
  console.log(`READ\tarbiterBondBps\t${await arb.arbiterBondBps()}\texpected ${ARBITER_BOND_BPS}`);
  console.log(`READ\tarbiterBond\t${ethers.formatEther(await arb.arbiterBond())}`);
}

main().catch((e) => {
  console.error("FAILED:", e.shortMessage || e.message || e);
  process.exitCode = 1;
});
