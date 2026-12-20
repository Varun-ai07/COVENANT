#!/usr/bin/env node
/**
 * Does the sandbox leak a zombie and a namespace per step?
 *
 * bwrap forks a child that becomes PID 1 in a new PID namespace. When the sandbox
 * ends, that child reparents to whatever is above the server. If nothing there
 * waits, it stays a zombie and its user namespace lives on: one of each per
 * sandboxed step, forever.
 *
 * This measures the counts around a run of real sandboxed steps and prints them.
 * Run it bare to see the leak, and under covenant-init (or tini, s6, or a
 * container's --init) to see it flat:
 *
 *   node verifier/proofs/reaping-flat.mjs --steps 100
 *   mcp/tools/covenant-init node verifier/proofs/reaping-flat.mjs --steps 100 --assert-flat
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const sandboxPath = join(ROOT, "mcp", "dist", "lib", "sandbox.js");
if (!existsSync(sandboxPath)) {
  console.error("reaping-flat: mcp/dist is not built. Run `npm run build` first.");
  process.exit(2);
}
const { runIsolatedAsync } = await import(sandboxPath);

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const steps = Number(arg("steps", "100"));
const assertFlat = process.argv.includes("--assert-flat");

const count = (cmd) => Number(execFileSync("sh", ["-c", cmd], { encoding: "utf-8" }).trim() || 0);
const processes = () => count("ps -e --no-headers | wc -l");
const zombies = () => count("ps -eo stat= | grep -c '^Z' || true");
const namespaces = () => count("ls -l /proc/*/ns/pid 2>/dev/null | awk '{print $NF}' | sort -u | wc -l");

const snapshot = () => ({ processes: processes(), zombies: zombies(), namespaces: namespaces() });
const before = snapshot();
for (let i = 0; i < steps; i++) {
  await runIsolatedAsync("sh", ["-c", "echo step"], { cwd: "/tmp", timeoutMs: 20000 });
}
// A sandbox that has just been reaped can still have a process finishing its
// exit, so the counts are read once they settle rather than 500ms later. The
// wait is bounded: a leak does not settle, it only grows.
const started = Date.now();
let after = snapshot();
while (Date.now() - started < 15_000) {
  const settled =
    after.processes <= before.processes &&
    after.zombies <= before.zombies &&
    after.namespaces <= before.namespaces;
  if (settled) break;
  await new Promise((r) => setTimeout(r, 250));
  after = snapshot();
}
const settleMs = Date.now() - started;

const delta = {
  processes: after.processes - before.processes,
  zombies: after.zombies - before.zombies,
  namespaces: after.namespaces - before.namespaces,
};
const report = {
  steps,
  settleMs,
  before,
  after,
  delta,
  perStep: {
    processes: +(delta.processes / steps).toFixed(3),
    zombies: +(delta.zombies / steps).toFixed(3),
    namespaces: +(delta.namespaces / steps).toFixed(3),
  },
};
console.log(JSON.stringify(report, null, 2));

if (assertFlat) {
  const grew = Object.entries(delta).filter(([, v]) => v !== 0);
  if (grew.length > 0) {
    console.error(`reaping-flat: counts moved under the wrapper: ${grew.map(([k, v]) => `${k} +${v}`).join(", ")}`);
    process.exit(1);
  }
  console.log(`reaping-flat: flat over ${steps} steps`);
}
