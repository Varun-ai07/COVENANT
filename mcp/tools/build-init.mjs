/**
 * Build covenant-init, the reaping init the MCP server runs under.
 *
 * bwrap forks a child that becomes PID 1 in a new PID namespace. When the sandbox
 * ends that child is reparented to the container's PID 1, which never waits, so it
 * stays a zombie and its namespace lives on. Measured on the async engine, on this
 * box: 1.01 zombies and 1.01 namespaces per sandboxed step, and 0 of both across
 * 300 steps under this wrapper.
 *
 * Best effort by design: without a C compiler the server still runs, it just needs
 * an init from elsewhere (tini, s6, `docker run --init`, or this binary built on a
 * machine that has a compiler).
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "covenant-init.c");
const target = join(here, "covenant-init");

const compiler = ["cc", "gcc", "clang"].find((name) => {
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

if (!compiler) {
  console.error("build-init: no C compiler found; covenant-init was not built");
  console.error("build-init: run the server under tini, s6 or `docker run --init` instead");
  process.exit(0);
}

execFileSync(compiler, ["-O2", "-Wall", "-Wextra", "-o", target, source], { stdio: "inherit" });
if (!existsSync(target)) {
  console.error("build-init: the compiler produced no binary");
  process.exit(1);
}
console.log(`build-init: ${target}`);
