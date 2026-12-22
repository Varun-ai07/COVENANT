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
 * Three ways to make the namespace, tried in order, each proven by running the
 * sandbox's own probe inside it before the real command goes near it:
 *
 *   1. unshare --pid as root (sudo -n). The CI runner's own bwrap cannot nest -
 *      a sandbox inside a bwrap namespace reports itself unavailable - and root
 *      in the initial user namespace can still make one, so this is the one that
 *      works there.
 *   2. unshare --pid unprivileged, for a host that allows user namespaces.
 *   3. bwrap --unshare-pid --as-pid-1, which works where nesting is permitted
 *      (a developer box, usually).
 *
 * A mechanism that cannot run a sandbox inside itself is not a mechanism: the
 * probe is the sandbox's own bwrap invocation, so a namespace that cannot nest
 * one is skipped rather than reported as an environment where nothing leaked.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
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

/** The sandbox's own probe: if this cannot run inside a mechanism, neither can a step. */
const SANDBOX_PROBE = ["/bin/sh", "-c", "bwrap --unshare-all --die-with-parent --ro-bind / / -- /bin/true"];

const absolute = (program) => {
  if (isAbsolute(program)) return program;
  if (program.includes("/")) return resolve(program);
  const found = spawnSync("/bin/sh", ["-c", `command -v ${program}`], { encoding: "utf-8" });
  return found.status === 0 ? found.stdout.trim() : program;
};

const mechanisms = [
  {
    label: "unshare --pid as root",
    program: "sudo",
    args: (cmd) => ["-n", "unshare", "--pid", "--fork", "--mount-proc", INIT, ...cmd],
  },
  {
    label: "unshare --pid",
    program: "unshare",
    args: (cmd) => ["--pid", "--fork", "--mount-proc", INIT, ...cmd],
  },
  {
    label: "bwrap --unshare-pid --as-pid-1",
    program: "bwrap",
    args: (cmd) => [
      "--unshare-pid",
      "--as-pid-1",
      "--die-with-parent",
      "--dev-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      INIT,
      ...cmd,
    ],
  },
];

// Under sudo the PATH is reset, so the program has to be named in full.
const resolved = [absolute(command[0]), ...command.slice(1)];

const rejections = [];
let chosen = null;
for (const mechanism of mechanisms) {
  const probe = spawnSync(mechanism.program, mechanism.args(SANDBOX_PROBE), {
    encoding: "utf-8",
    timeout: 30_000,
  });
  const detail = (probe.stderr || probe.error?.message || "").trim().split("\n").slice(-1)[0] ?? "";
  if (probe.status === 0) {
    chosen = mechanism;
    break;
  }
  rejections.push(`${mechanism.label}: ${detail || `exit ${probe.status ?? "none"}`}`);
}

if (!chosen) {
  console.error("leaky-namespace: no mechanism here can put a pid namespace above the proof and still run the sandbox inside it.");
  console.error("leaky-namespace: without one, a leak would be reaped by the host's own init and this proof would prove nothing.");
  for (const rejection of rejections) console.error(`leaky-namespace:   tried ${rejection}`);
  process.exit(2);
}

console.log(`leaky-namespace: ${chosen.label}; pid 1 is leaky-init, which waits for the one command it starts and for nothing else`);
console.log(`leaky-namespace: running ${resolved.join(" ")}`);
const run = spawnSync(chosen.program, chosen.args(resolved), { stdio: "inherit" });
if (run.error) {
  console.error(`leaky-namespace: could not start ${chosen.program}: ${run.error.message}`);
  process.exit(2);
}
if (run.signal) {
  console.error(`leaky-namespace: the run was killed by ${run.signal}`);
  process.exit(1);
}
process.exit(run.status ?? 1);
