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

/** Every process, so a count that moves can name what moved it. */
const processList = () =>
  execFileSync("sh", ["-c", "ps -eo pid=,ppid=,etimes=,args= 2>/dev/null | head -2000"], { encoding: "utf-8" })
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
      return m ? { pid: Number(m[1]), ppid: Number(m[2]), etimes: Number(m[3]), args: m[4].slice(0, 160) } : null;
    })
    .filter(Boolean);

const before = snapshot();
const beforeList = processList();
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

// Printed on every run, not only on failure: with a delta of any sign the reader
// needs to see what appeared to know whether the count is describing the tree or
// the host. See the note on the assertion below.
{
  const beforePids = new Set(beforeList.map((p) => p.pid));
  const appeared = processList().filter((p) => !beforePids.has(p.pid));
  if (appeared.length) {
    console.log(`processes that appeared (${appeared.length}):`);
    for (const p of appeared.slice(0, 12)) console.log(`  pid ${p.pid} ppid ${p.ppid} age ${p.etimes}s ${p.args}`);
  } else {
    console.log("no process appeared during the run");
  }
}

if (assertFlat) {
  // Growth is the leak. A count that went down is the host's own processes coming
  // and going between the two readings - this run failed on "processes +-1,
  // namespaces +-1" with nothing of ours left behind, which is a measurement of the
  // runner, not of the wrapper.
  //
  // Known blind spot, named rather than papered over: a raw delta conflates two
  // populations. If the tree leaves two processes behind and the host loses three
  // in the same window the delta is negative and this passes. The fix is
  // attribution - count only processes descended from this harness, or run it in
  // its own cgroup - and until then every run prints the processes that appeared,
  // so a negative delta is visible to a reader instead of silently green.
  const grew = Object.entries(delta).filter(([, v]) => v > 0);
  if (grew.length > 0) {
    console.error(`reaping-flat: counts moved under the wrapper: ${grew.map(([k, v]) => `${k} +${v}`).join(", ")}`);
    // A count that moved is only half a report. Name the processes that were not
    // there before, so the next reader does not have to guess whether this is an
    // escaped sandbox, the measurement's own shell, or something on the host.
    const beforePids = new Set(beforeList.map((p) => p.pid));
    const appeared = processList().filter((p) => !beforePids.has(p.pid));
    console.error(`reaping-flat: processes that appeared (${appeared.length}):`);
    for (const p of appeared.slice(0, 12)) console.error(`  pid ${p.pid} ppid ${p.ppid} age ${p.etimes}s ${p.args}`);
    process.exit(1);
  }
  console.log(`reaping-flat: flat over ${steps} steps`);
}
