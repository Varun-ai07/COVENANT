/**
 * Chain lifecycle for the proof harness.
 *
 * Every section runs against a freshly started Hardhat node with the repo's own
 * deploy script, because the box that runs this kills background children when
 * the call ends. One section = one chain = one deploy.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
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

/** Newest mtime among the Solidity sources and the build config, or 0. */
function newestSourceMtime() {
  let newest = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== "artifacts" && e.name !== "cache") walk(path);
        continue;
      }
      if (!e.name.endsWith(".sol")) continue;
      const m = statSync(path).mtimeMs;
      if (m > newest) newest = m;
    }
  };
  walk(join(CONTRACTS_DIR, "contracts"));
  for (const config of ["hardhat.config.ts", "hardhat.config.js", "hardhat.config.cjs", "package.json"]) {
    const path = join(CONTRACTS_DIR, config);
    if (existsSync(path)) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

/**
 * Refuse to run on a tree that has no compiled contracts, or that has compiled
 * contracts older than the sources they came from.
 *
 * A fresh checkout has no artifacts at all: `artifacts/` is gitignored, so a
 * clean runner used to fail here with an error telling you to run something
 * that would not have fixed it. A leftover artifact from an earlier contract
 * version is worse than no artifact, because the run goes green on bytecode
 * nobody deployed today. Both are caught here, before any section runs.
 */
export function assertArtifacts() {
  const marker = join(CONTRACTS_DIR, "artifacts", "contracts", "v5", "core", "CovenantEscrow.sol", "CovenantEscrow.json");
  if (!existsSync(marker)) {
    throw new Error(
      "contracts are not compiled (no CovenantEscrow artifact). Run `npm run prove` from the repo root, " +
        "which installs the contracts toolchain and compiles them, or `npm ci --prefix contracts && npm --prefix contracts run compile`."
    );
  }
  const built = statSync(marker).mtimeMs;
  const newest = newestSourceMtime();
  if (newest > built) {
    const which = new Date(newest).toISOString();
    const when = new Date(built).toISOString();
    throw new Error(
      `contracts are stale: a source file changed at ${which} but the artifacts were compiled at ${when}. ` +
        "Recompile before proving anything: `npm run prove` (which compiles first) or `npm --prefix contracts run compile`."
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

  // A node that dies mid-section used to surface only as "socket hang up" on
  // whatever call came next, which says nothing about which process died or
  // why. Record the exit and report it with the failure.
  let nodeExit = null;
  node.on("exit", (code, signal) => {
    nodeExit = { code, signal, at: new Date().toISOString() };
  });
  node.on("error", (e) => {
    nodeExit = { code: null, signal: null, error: e.message, at: new Date().toISOString() };
  });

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

  const describeNode = () => {
    const parts = [];
    if (nodeExit) {
      parts.push(
        `the hardhat node exited (code ${nodeExit.code}, signal ${nodeExit.signal}` +
          (nodeExit.error ? `, error ${nodeExit.error}` : "") +
          `) at ${nodeExit.at}`
      );
    } else {
      parts.push("the hardhat node was still running");
    }
    const oom = readOomKills();
    parts.push(oom === null ? "cgroup oom_kill count: not readable here" : `cgroup oom_kill count: ${oom}`);
    const tail = nodeLog.trim().split("\n").slice(-25).join("\n");
    if (tail) parts.push(`node output (last 25 lines):\n${tail}`);
    return parts.join("\n");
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
    try {
      return await fn(addresses);
    } catch (e) {
      // Only add the chain's own state to a failure, never to a pass.
      throw new Error(`${e && e.message ? e.message : e}\n\n[chain] ${describeNode()}`);
    }
  } finally {
    stop();
    await sleep(500);
    if (original !== null) writeFileSync(ADDRESS_FILE, original);
  }
}

/**
 * The runner's cgroup OOM kill count, or null when it cannot be read. A node
 * that disappears under memory pressure leaves this number behind; a node that
 * was signalled by another process does not.
 */
export function readOomKills() {
  for (const path of ["/sys/fs/cgroup/memory.events", "/sys/fs/cgroup/memory/memory.oom_control"]) {
    try {
      const text = readFileSync(path, "utf8");
      const m = text.match(/oom_kill(?:ed)?\s+(\d+)/);
      if (m) return Number(m[1]);
    } catch {
      /* not readable here */
    }
  }
  return null;
}

export function etherscanless(address) {
  return address;
}
