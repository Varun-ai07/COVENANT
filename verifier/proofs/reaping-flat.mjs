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
 *
 * Both of those only mean something where a leak is visible. On a host whose
 * PID 1 reaps, a wrapper that does nothing at all also comes out flat, so the
 * proof runs under leaky-namespace.mjs in CI, and the bare run there asserts
 * that the environment leaks (--assert-leaks) before the wrapped run asserts
 * that it does not:
 *
 *   node verifier/proofs/leaky-namespace.mjs \
 *     node verifier/proofs/reaping-flat.mjs --steps 100 --assert-leaks
 *   node verifier/proofs/leaky-namespace.mjs \
 *     mcp/tools/covenant-init node verifier/proofs/reaping-flat.mjs --steps 100 --assert-flat
 *
 * The counts are attributed, not raw: see lib/process-attribution.mjs. Only
 * processes this harness could have created are counted, so a kworker the kernel
 * starts mid-run cannot fail the proof and a leak cannot be hidden by host
 * processes exiting at the same time. Everything excluded is still printed, with
 * the reason it was excluded.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  USER_HZ,
  assess,
  readProcessTable,
  readUptimeTicks,
} from "./lib/process-attribution.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const sandboxPath = join(ROOT, "mcp", "dist", "lib", "sandbox.js");
if (!existsSync(sandboxPath)) {
  console.error("reaping-flat: mcp/dist is not built. Run `npm run build` first.");
  process.exit(2);
}
if (!existsSync("/proc/uptime")) {
  console.error("reaping-flat: /proc is not readable, so process start times cannot be attributed.");
  process.exit(2);
}
const { runIsolatedAsync, sandboxAvailable } = await import(sandboxPath);

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const steps = Number(arg("steps", "100"));
const assertFlat = process.argv.includes("--assert-flat");
const assertLeaks = process.argv.includes("--assert-leaks");
if (assertFlat && assertLeaks) {
  console.error("reaping-flat: --assert-flat and --assert-leaks are opposite claims; pass one of them.");
  process.exit(2);
}

// Without bubblewrap the steps run unnamespaced: there is no pid namespace to
// leak, so the run can only show that host churn does not fail it. Say so, rather
// than printing a green that reads as "the wrapper reaps".
const namespaced = sandboxAvailable();
if (!namespaced) {
  console.log(
    "reaping-flat: bubblewrap is not available here, so these steps ran without a pid namespace: " +
      "there is no namespace to leak and this run says nothing about reaping one.",
  );
}

const HARNESS_PID = process.pid;
// Every process that starts at or after this tick is inside the window, so an
// orphan that reparents to the harness's own init while the steps run is
// attributable to them. Read before the first snapshot so the two agree.
const windowStartTicks = readUptimeTicks();
const beforeTable = readProcessTable();

const judge = () =>
  assess({ beforeTable, afterTable: readProcessTable(), harnessPid: HARNESS_PID, windowStartTicks });

for (let i = 0; i < steps; i++) {
  await runIsolatedAsync("sh", ["-c", "echo step"], { cwd: "/tmp", timeoutMs: 20000 });
}
// A sandbox that has just been reaped can still have a process finishing its
// exit, so the counts are read once they settle rather than 500ms later. The
// wait is bounded: a leak does not settle, it only grows.
const started = Date.now();
let run = judge();
// Only a wrapper is expected to settle. A leak does not settle, it only grows, so
// the run that is supposed to leak does not sit here for the whole wait.
while (assertFlat && Date.now() - started < 15_000 && run.grew.length > 0) {
  await new Promise((r) => setTimeout(r, 250));
  run = judge();
}
const settleMs = Date.now() - started;

const report = {
  steps,
  settleMs,
  harnessPid: HARNESS_PID,
  before: run.beforeCounts,
  after: run.afterCounts,
  delta: run.delta,
  perStep: {
    processes: +(run.delta.processes / steps).toFixed(3),
    zombies: +(run.delta.zombies / steps).toFixed(3),
    namespaces: +(run.delta.namespaces / steps).toFixed(3),
  },
  attribution: {
    before: run.before.counts,
    after: run.after.counts,
  },
};
console.log(JSON.stringify(report, null, 2));

// Printed on every run, not only on failure: a reader needs to know how much of
// the table was excluded before they can tell whether a count describes the tree
// or the host.
const attributionLine = (side) =>
  `${side.counts.seen} processes seen, ${side.counts.kernelThreads} kernel threads excluded, ` +
  `${side.counts.unattributable} unattributable excluded, ${side.counts.attributable} attributable`;
console.log(`reaping-flat: attribution before: ${attributionLine(run.before)}`);
console.log(`reaping-flat: attribution after: ${attributionLine(run.after)}`);
console.log(
  `reaping-flat: namespaces attributable: ${run.beforeCounts.namespaces} before, ` +
    `${run.afterCounts.namespaces} after, ${run.newNamespaces.length} new`,
);

const ageOf = (row) => Math.max(0, Math.round((readUptimeTicks() - row.starttime) / USER_HZ));
const rank = { attributable: 0, "kernel-thread": 1, unattributable: 2 };
const appeared = [...run.appeared].sort((a, b) => rank[a.kind] - rank[b.kind] || a.pid - b.pid);
if (appeared.length === 0) {
  console.log("no process appeared during the run");
} else {
  console.log(`processes that appeared (${appeared.length}):`);
  for (const row of appeared.slice(0, 40)) {
    const where = `pid ${row.pid} ppid ${row.ppid} age ${ageOf(row)}s ${row.args} (${row.reason})`;
    console.log(`  ${row.kind.padEnd(14)} ${where}`);
  }
  if (appeared.length > 40) console.log(`  ... ${appeared.length - 40} more not shown`);
}

if (assertLeaks) {
  // The other direction of the same proof. A run in an environment that reaps
  // on its own would be flat even under a wrapper that does nothing, so a flat
  // bare run here is a failure of the environment, not a pass: it would make the
  // wrapped run beside it evidence of nothing. Refuse to report one.
  if (!namespaced) {
    console.error(
      "reaping-flat: --assert-leaks needs a pid namespace to leak, and bubblewrap is not available here.",
    );
    process.exit(2);
  }
  if (run.grew.length === 0) {
    console.error(
      "reaping-flat: nothing leaked in an environment built to leak: something above this run reaps orphans, " +
        "so a flat run under the wrapper beside it would say nothing about the wrapper.",
    );
    process.exit(1);
  }
  console.log(`reaping-flat: leaks as expected: ${run.grew.map((g) => `${g.what} +${g.by}`).join(", ")}`);
}

if (assertFlat) {
  // Growth of the attributable set is the leak: an attributable process or pid
  // namespace that was not there before the steps ran. Everything else on the
  // table - kernel threads, host services, processes that came and went on their
  // own - is printed above and cannot fail this.
  if (run.grew.length > 0) {
    const moved = run.grew.map((g) => `${g.what} +${g.by}`).join(", ");
    console.error(`reaping-flat: counts moved under the wrapper: ${moved}`);
    // A count that moved is only half a report. Name the processes that carry
    // it, so the next reader does not have to guess whether this is an escaped
    // sandbox or the measurement itself.
    for (const row of run.appearedAttributable.slice(0, 12)) {
      console.error(`  pid ${row.pid} ppid ${row.ppid} age ${ageOf(row)}s ${row.args} (${row.reason})`);
    }
    process.exit(1);
  }
  console.log(`reaping-flat: flat over ${steps} steps${namespaced ? "" : " (unnamespaced)"}`);
}
