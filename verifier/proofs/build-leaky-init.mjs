/**
 * Build leaky-init, the PID 1 the reaping proof runs under.
 *
 * The proof can only fail for a leak where a leak is visible. On a host whose
 * PID 1 reaps (the CI runner's systemd) nothing is left behind either way, so
 * leaky-init is put in a pid namespace above the harness to be the parent that
 * never waits. Without it the proof still runs, it just cannot show a leak.
 *
 * Same compiler discovery as mcp/tools/build-init.mjs: cc, then gcc, then clang,
 * and a clear exit 0 when none is present so a machine without a compiler does
 * not fail a build over a test fixture.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "leaky-init.c");
const target = join(here, "leaky-init");

const compiler = ["cc", "gcc", "clang"].find((name) => {
  try {
    execFileSync(name, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
});

if (!compiler) {
  console.error("build-leaky-init: no C compiler found; leaky-init was not built");
  console.error("build-leaky-init: the reaping proof cannot show a leak on this machine without it");
  process.exit(0);
}

execFileSync(compiler, ["-O2", "-Wall", "-Wextra", "-o", target, source], { stdio: "inherit" });
if (!existsSync(target)) {
  console.error("build-leaky-init: the compiler produced no binary");
  process.exit(1);
}
console.log(`build-leaky-init: ${target}`);
