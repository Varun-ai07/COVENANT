#!/usr/bin/env node
/**
 * S3 dry run: prints the exact steps to move every proxy from the single EOA
 * owner to a Safe 2-of-3 behind a 48h timelock. It never sends a transaction.
 *
 *   node scripts/security/dry-run-ownership-transfer.cjs
 *   SAFE_ADDRESS=0x... node scripts/security/dry-run-ownership-transfer.cjs
 *
 * Reads only: eth_call owner() against Base Sepolia.
 */
const { ethers } = require("ethers");

const RPC = process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";
const SAFE = process.env.SAFE_ADDRESS || "<SAFE_2_OF_3_ADDRESS>";
const TIMELOCK_DELAY_SECONDS = 48 * 60 * 60;

const PROXIES = {
  CovenantIdentity: "0xFa1bFd34290bf12A2F09Ea24Cda05E71cc79c1fF",
  CovenantEscrow: "0x130e2027eB57C427Bf63E2B06d35B10CB20C4b77",
  CovenantSettlement: "0x61124E9aDAd3167ED1DB644a901a5838c8725251",
  CovenantArbitration: "0x4e7abC16c7f8bB65501bb451073a969345611D1d",
  CovenantAttestation: "0x945d1576B71fA332e16B5a5fBD6Ca661B4DD1b8D",
  CovenantGovernance: "0x128A14cf46D3a34c963AcF85a6EdEf6aF7A25342",
  TrainingMarketplace: "0x9A34ea8a30eD68c18b4Eb51B80916B90a7118f3D",
  GrantProgram: "0xE6ce269829E6c33A9038e055De026A804C5c464A",
  InsurancePool: "0x7855E3BDf7d5FdCa33fF911E8B4B034263214371",
  RevisionManager: "0xAEB709652712307092FE10Ffa0a58a0850b82Ad8",
};

const OWNER_ABI = ["function owner() view returns (address)", "function transferOwnership(address newOwner)"];
const TIMELOCK_ABI = [
  "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function execute(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt)",
  "function getMinDelay() view returns (uint256)",
];

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC);
  console.log("COVENANT ownership transfer — DRY RUN (nothing is sent)\n");
  console.log(`RPC            : ${RPC}`);
  console.log(`Target Safe    : ${SAFE}`);
  console.log(`Timelock delay : ${TIMELOCK_DELAY_SECONDS}s (48h)\n`);

  console.log("STEP 0 — current state");
  const owners = new Set();
  for (const [name, addr] of Object.entries(PROXIES)) {
    const c = new ethers.Contract(addr, OWNER_ABI, provider);
    let owner;
    try {
      owner = await c.owner();
    } catch (e) {
      owner = `ERROR: ${e.shortMessage || e.message}`;
    }
    owners.add(owner);
    console.log(`  ${name.padEnd(22)} ${addr}  owner=${owner}`);
  }
  console.log(`\n  distinct owners: ${owners.size} -> ${[...owners].join(", ")}`);
  if (owners.size !== 1) {
    console.log("  WARNING: proxies do not share one owner; review before transferring.");
  }

  console.log("\nSTEP 1 — deploy the timelock (from the current owner EOA)");
  console.log("  TimelockController(172800, [SAFE], [SAFE], 0x0000000000000000000000000000000000000000)");
  console.log("  - proposers = [Safe], executors = [Safe], admin = zero address");
  console.log("  - admin = 0x0 means the timelock administers itself; there is no backdoor admin.");
  console.log("  - do NOT leave the deploying EOA as admin.");

  console.log("\nSTEP 2 — transfer ownership of each proxy to the timelock");
  const iface = new ethers.Interface(OWNER_ABI);
  // Encoded against a placeholder address so the calldata can be inspected
  // before the timelock exists. Swap the trailing 40 hex characters for the real
  // timelock address when you are ready.
  const PLACEHOLDER = "0x1111111111111111111111111111111111111111";
  for (const [name, addr] of Object.entries(PROXIES)) {
    const data = iface.encodeFunctionData("transferOwnership", [PLACEHOLDER]);
    console.log(`  ${name.padEnd(22)} to=${addr}`);
    console.log(`    from = current owner EOA, data = ${data}   <- last 40 hex = timelock`);
  }

  console.log("\nSTEP 3 — verify after each transfer");
  for (const [name, addr] of Object.entries(PROXIES)) {
    console.log(`  owner(${name}) == <TIMELOCK_ADDRESS>   [${addr}]`);
  }

  console.log("\nSTEP 4 — how an upgrade happens from then on (48h, no shortcuts)");
  const tl = new ethers.Interface(TIMELOCK_ABI);
  const upgradeData = "0x<upgradeToAndCall(newImpl, initData)>";  // real calldata once you have the new implementation
  const salt = "0x" + "11".repeat(32);
  console.log("  1. Safe proposes:   " + tl.encodeFunctionData("schedule", ["<PROXY>", 0, upgradeData, ethers.ZeroHash, salt, TIMELOCK_DELAY_SECONDS]));
  console.log("  2. wait 48h");
  console.log("  3. Safe executes:   " + tl.encodeFunctionData("execute", ["<PROXY>", 0, upgradeData, ethers.ZeroHash, salt]));
  console.log("  Anyone can execute once the delay has passed; nobody can execute early.");

  console.log("\nSTEP 5 — consequences to accept before you start");
  console.log("  - pause() / unpause() are onlyOwner, so they also take 48h once the timelock owns the proxies.");
  console.log("    If you want an instant pause, that needs a pauser role in a contract upgrade (plan it as upgrade #1).");
  console.log("  - setAuthorizedSettlement / setAuthorizedArbitration / setPlatformFee become 48h operations too.");
  console.log("  - a timelock that cannot execute (wrong roles) freezes upgrades forever. Run STEP 3 before STEP 2 on a fork.");

  console.log("\nNothing was signed or sent.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
