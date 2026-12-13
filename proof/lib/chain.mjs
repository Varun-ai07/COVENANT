/**
 * Chain lifecycle for the proof harness.
 *
 * Every section runs against a freshly started Hardhat node with the repo's own
 * deploy script, because the box that runs this kills background children when
 * the call ends. One section = one chain = one deploy.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ethers } from "ethers";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CONTRACTS_DIR = join(ROOT, "contracts");
export const RPC_URL = process.env.PROOF_RPC_URL || "http://127.0.0.1:8545";

/** Hardhat's documented development mnemonic. Test ETH only, never a real key. */
const MNEMONIC = "test test test test test test test test test test test junk";

export const ADDRESS_FILE = join(CONTRACTS_DIR, "v5", "deployed-addresses.json");

export function provider() {
  // cacheTimeout 0: ethers otherwise reuses a cached nonce for a second
  // transaction from the same wallet and the node rejects it.
  return new ethers.JsonRpcProvider(RPC_URL, undefined, {
    cacheTimeout: 0,
    batchMaxCount: 1,
  });
}

export function wallet(index) {
  return ethers.HDNodeWallet.fromPhrase(
    MNEMONIC,
    undefined,
    `m/44'/60'/0'/0/${index}`
  ).connect(provider());
}

export function artifact(name) {
  const path = join(CONTRACTS_DIR, "artifacts", "contracts", "v5", "core", `${name}.sol`, `${name}.json`);
  return JSON.parse(readFileSync(path, "utf8")).abi;
}

export function addrs() {
  return {
    identity: process.env.PROOF_IDENTITY,
    escrow: process.env.PROOF_ESCROW,
    arbitration: process.env.PROOF_ARBITRATION,
    settlement: process.env.PROOF_SETTLEMENT,
  };
}

async function rpcAlive() {
  try {
    const res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }),
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function assertArtifacts() {
  const marker = join(CONTRACTS_DIR, "artifacts", "contracts", "v5", "core", "CovenantEscrow.sol", "CovenantEscrow.json");
  if (!existsSync(marker)) {
    throw new Error(
      "contracts are not compiled. Run `npm run prove` from the repo root, or `cd contracts && npx hardhat compile`."
    );
  }
}

/** Parse the ten proxy addresses out of the deploy script's own output. */
function parseAddresses(output) {
  const found = {};
  let current = null;
  for (const line of output.split("\n")) {
    const deploying = line.match(/^\s*\d+\.\s+Deploying\s+(\w+)\s+proxy/);
    if (deploying) {
      current = deploying[1];
      continue;
    }
    const proxy = line.match(/^\s*Proxy:\s*(0x[0-9a-fA-F]{40})/);
    if (proxy && current) {
      found[current] = proxy[1];
      current = null;
    }
  }
  return found;
}

async function deploy() {
  const out = await runCapture("npx", ["hardhat", "run", "scripts/deploy-v5.cjs", "--network", "localhost"], CONTRACTS_DIR, 180_000);
  if (out.code !== 0) {
    throw new Error(`deploy-v5.cjs failed (exit ${out.code}):\n${out.text.slice(-2000)}`);
  }
  const addresses = parseAddresses(out.text);
  const required = [
    "CovenantIdentity",
    "CovenantEscrow",
    "CovenantSettlement",
    "CovenantArbitration",
    "CovenantAttestation",
    "CovenantGovernance",
    "TrainingMarketplace",
    "GrantProgram",
    "InsurancePool",
    "RevisionManager",
  ];
  const missing = required.filter((n) => !addresses[n]);
  if (missing.length > 0) {
    throw new Error(`deploy-v5.cjs did not report all ten proxies; missing: ${missing.join(", ")}`);
  }
  return addresses;
}

/** Run a command to completion and return its combined output. */
export function runCapture(command, args, cwd, timeoutMs = 120_000, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let text = "";
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${command} ${args.join(" ")} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, text });
    });
  });
}

/**
 * Start a clean node, deploy, hand the addresses to `fn`, always shut down.
 */
export async function withChain(fn) {
  if (await rpcAlive()) {
    throw new Error(
      `something is already listening on ${RPC_URL}. Stop it first: the proof needs a clean chain.`
    );
  }
  const original = existsSync(ADDRESS_FILE) ? readFileSync(ADDRESS_FILE) : null;

  const node = spawn("npx", ["hardhat", "node"], {
    cwd: CONTRACTS_DIR,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let nodeLog = "";
  node.stdout.on("data", (d) => (nodeLog += d));
  node.stderr.on("data", (d) => (nodeLog += d));

  const stop = () => {
    try {
      process.kill(-node.pid, "SIGKILL");
    } catch {
      try {
        node.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  };

  try {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (await rpcAlive()) break;
      await sleep(500);
    }
    if (!(await rpcAlive())) {
      throw new Error(`hardhat node did not come up on ${RPC_URL}:\n${nodeLog.slice(-2000)}`);
    }
    const addresses = await deploy();
    return await fn(addresses);
  } finally {
    stop();
    await sleep(500);
    if (original !== null) writeFileSync(ADDRESS_FILE, original);
  }
}

export function etherscanless(address) {
  return address;
}
