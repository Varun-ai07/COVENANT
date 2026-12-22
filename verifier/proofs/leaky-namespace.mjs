#!/usr/bin/env node
/**
 * Run a command under a PID 1 that never waits for anything it did not start.
 *
 * The reaping proof asks one question: does covenant-init leave a zombie and a
 * pid namespace behind per sandboxed step? On a host whose own PID 1 reaps
 * (systemd on the CI runner), the answer is no whether or not covenant-init
 * does anything, so the proof cannot fail and its green is a ritual.
 *
 * This wrapper builds the environment the question needs: a fresh pid namespace
 * whose PID 1 is leaky-init, a parent that waits for the one command it started
 * and for nothing else. A sandbox that escapes to it stays a zombie there and
 * keeps its pid namespace alive, so a wrapper that fails to reap leaves visible
 * evidence and the proof goes red. Nothing above it can reap the leak away.
 *
 *   node verifier/proofs/leaky-namespace.mjs \
 *     node verifier/proofs/reaping-flat.mjs --steps 100 --assert-leaks
 *   node verifier/proofs/leaky-namespace.mjs \
 *     mcp/tools/covenant-init node verifier/proofs/reaping-flat.mjs --steps 100 --assert-flat
 *
 * The namespace is made with bubblewrap, the same tool the sandbox itself needs,
 * so a host that cannot run the sandbox cannot run this either and says so.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const INIT = join(HERE, "leaky-init");

const separator = process.argv.indexOf("--");
const command = process.argv.slice(separator === -1 ? 2 : separator + 1);
if (command.length === 0) {
  console.error("usage: node verifier/proofs/leaky-namespace.mjs -- <command> [args...]");
  process.exit(2);
}
if (!existsSync(INIT)) {
  console.error(`leaky-namespace: ${INIT} is not built. Run \`node verifier/proofs/build-leaky-init.mjs\`.`);
  process.exit(2);
}

const probe = spawnSync("bwrap", ["--version"], { encoding: "utf-8" });
if (probe.error || probe.status !== 0) {
  console.error("leaky-namespace: bubblewrap is not available, so no pid namespace can be created here.");
  console.error("leaky-namespace: without one there is nothing for a sandbox to leak, and this run proves nothing.");
  process.exit(2);
}

// --as-pid-1 makes leaky-init the sandbox's PID 1 instead of bwrap's own
// reaping stub; --die-with-parent takes the namespace down with a cancelled
// step rather than leaving it to time out.
const args = [
  "--unshare-pid",
  "--as-pid-1",
  "--die-with-parent",
  "--dev-bind",
  "/",
  "/",
  "--proc",
  "/proc",
  INIT,
  ...command,
];

console.log(`leaky-namespace: pid 1 is leaky-init, which waits for the one command it starts and for nothing else`);
console.log(`leaky-namespace: running ${command.join(" ")}`);
const run = spawnSync("bwrap", args, { stdio: "inherit" });
if (run.error) {
  console.error(`leaky-namespace: bwrap could not start: ${run.error.message}`);
  process.exit(2);
}
if (run.signal) {
  console.error(`leaky-namespace: the run was killed by ${run.signal}`);
  process.exit(1);
}
process.exit(run.status ?? 1);
