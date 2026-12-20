/**
 * The standing COVENANT money harness. One command, one network switch.
 *
 *   node audit/run.mjs                          # local hardhat: deploy + every check
 *   node audit/run.mjs --network base-sepolia   # the same checks against the live proxies
 *
 * Local mode starts a fresh chain, deploys with contracts/scripts/deploy-full.cjs,
 * and runs three suites against it: the contract money path, the MCP tool path and
 * the verifier path. Remote mode reads contracts/v5/deployed-addresses.<network>.json
 * and needs funded keys in the environment (COVENANT_DEPLOYER_KEY, _CLIENT_KEY,
 * _WORKER_KEY, _FOURTH_KEY ... and _VERIFIER_KEY). Every transaction is printed
 * with its explorer link when the chain is a Base network.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const CONTRACTS = join(ROOT, "contracts");
const args = process.argv.slice(2);
const netIdx = args.indexOf("--network");
const NETWORK = netIdx >= 0 ? args[netIdx + 1] : "local";
// Optional suite filter, so a slow chain can run one suite per invocation.
const onlyIdx = args.indexOf("--only");
const ONLY = onlyIdx >= 0 ? args[onlyIdx + 1] : "";
const IS_LOCAL = NETWORK === "local";

const RPC = IS_LOCAL ? "http://127.0.0.1:8545" : (process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpcAlive() {
  try {
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch { return false; }
}

async function localChain() {
  if (await rpcAlive()) throw new Error(`${RPC} is already in use; stop it so the run starts clean`);
  const node = spawn("npx", ["hardhat", "node"], { cwd: CONTRACTS, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  node.stdout.on("data", (d) => (log += d));
  node.stderr.on("data", (d) => (log += d));
  const stop = () => {
    try {
      process.kill(-node.pid, "SIGKILL");
    } catch {
      // already gone
    }
  };
  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && !(await rpcAlive())) await sleep(500);
    if (!(await rpcAlive())) throw new Error(`hardhat node did not start:\n${log.slice(-1500)}`);
    const MNEMONIC = "test test test test test test test test test test test junk";
    const deployer = ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, "m/44'/60'/0'/0/0").address;
    // A separate account, so the local run proves a deployment whose arbiter is
    // not the deployer, the same shape a real chain has to use.
    const arbiter = ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, "m/44'/60'/0'/0/8").address;
    const out = spawnSync("npx", ["hardhat", "run", "scripts/deploy-full.cjs", "--network", "localhost"], {
      cwd: CONTRACTS,
      env: { ...process.env, VERIFIER_ADDRESS: deployer, ARBITER_ADDRESS: arbiter },
      encoding: "utf8",
    });
    if (out.status !== 0) throw new Error(`deploy failed:\n${(out.stdout || "") + (out.stderr || "")}`.slice(-2500));
    const line = (out.stdout || "").split("\n").find((l) => l.startsWith("DEPLOYED "));
    if (!line) throw new Error("deploy-full.cjs printed no DEPLOYED record");
    return { record: JSON.parse(line.slice("DEPLOYED ".length)), stop };
  } catch (e) {
    stop();
    throw e;
  }
}

function remoteRecord() {
  const file = join(CONTRACTS, "v5", `deployed-addresses.${NETWORK}.json`);
  if (!existsSync(file)) throw new Error(`no deployment record at ${file}: deploy first`);
  return JSON.parse(readFileSync(file, "utf8"));
}

function runSuite(name, file, env) {
  console.log(`\n=== ${name} ===`);
  const res = spawnSync(process.execPath, [join(ROOT, "audit", file)], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  process.stdout.write(res.stdout || "");
  if (res.stderr) process.stderr.write(res.stderr);
  return res.status === 0;
}

let chain = null;
try {
  let record;
  if (IS_LOCAL) {
    console.log(`starting a fresh local chain on ${RPC}`);
    chain = await localChain();
    record = chain.record;
  } else {
    record = remoteRecord();
    console.log(`using the ${NETWORK} deployment recorded in deployed-addresses.${NETWORK}.json`);
    if (!(await rpcAlive())) throw new Error(`${RPC} did not answer`);
  }

  const env = {
    COVENANT_NETWORK: NETWORK,
    COVENANT_CHAIN_ID: String(record.chainId),
    COVENANT_PREDEPLOYED: "1",
    PROOF_RPC_URL: RPC,
    PROOF_IDENTITY: record.contracts.CovenantIdentity,
    PROOF_ESCROW: record.contracts.CovenantEscrow,
    PROOF_ARBITRATION: record.contracts.CovenantArbitration,
    PROOF_SETTLEMENT: record.contracts.CovenantSettlement,
  };

  console.log(`\nnetwork ${record.network} chain ${record.chainId}`);
  for (const [n, a] of Object.entries(record.contracts)) console.log(`  ${n.padEnd(22)} ${a}`);

  // On a real chain every role needs a funded key, and a missing one is reported
  // rather than turned into a crash halfway through a suite.
  const missing = (names) => names.filter((n) => !process.env[n]);
  const skip = (label, names) => {
    console.log(`\n=== ${label} ===\nSKIP\tmissing ${names.join(", ")}`);
    return true;
  };
  const results = [];
  const wanted = (name) => !ONLY || name.includes(ONLY);
  const flowMissing = IS_LOCAL ? [] : missing(["COVENANT_DEPLOYER_KEY", "COVENANT_CLIENT_KEY", "COVENANT_WORKER_KEY", "COVENANT_FOURTH_KEY", "COVENANT_FIFTH_KEY", "COVENANT_SIXTH_KEY", "COVENANT_SEVENTH_KEY"]);
  if (wanted("contract money path")) results.push(["contract money path", flowMissing.length ? skip("contract money path", flowMissing) : runSuite("contract money path", "flow.mjs", env)]);
  const mcpMissing = IS_LOCAL ? [] : missing(["COVENANT_CLIENT_KEY"]);
  if (wanted("MCP tool path")) results.push(["MCP tool path", mcpMissing.length ? skip("MCP tool path", mcpMissing) : runSuite("MCP tool path", "mcp-check.mjs", env)]);
  const verMissing = IS_LOCAL ? [] : missing(["COVENANT_CLIENT_KEY", "COVENANT_WORKER_KEY", "COVENANT_VERIFIER_KEY"]);
  if (wanted("verifier path")) results.push(["verifier path", verMissing.length ? skip("verifier path", verMissing) : runSuite("verifier path", "verifier-check.mjs", env)]);

  console.log("\n=== summary ===");
  for (const [name, ok] of results) console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
  const failed = results.filter(([, ok]) => !ok).length;
  const skipped = results.filter(([name]) => !name).length;
  console.log(`  ${results.length - failed}/${results.length} suites passed on ${record.network}${skipped ? ` (${skipped} skipped)` : ""}`);
  process.exitCode = failed === 0 ? 0 : 1;
} catch (e) {
  console.error(`\nharness error: ${e.message}`);
  process.exitCode = 1;
} finally {
  if (chain) chain.stop();
}
