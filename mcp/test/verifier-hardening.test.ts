/**
 * Security regression tests for the auto-verifier trust boundary.
 *
 * Finding 1: the repo URL was validated with an unanchored regex and then
 * interpolated into a shell command, so a worker could submit
 * `https://github.com/a/b$(command)` and execute it on the verifier host — the
 * process that holds the key that releases escrow.
 *
 * Finding 2: checkBuild ran `npm run build || true`, so any repo with a
 * package.json scored 100 on build even when nothing compiled, which is how a
 * worker could clear the 70-point auto-approve bar with no working code.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSafeRepoUrl, cloneRepo } from "../src/lib/verify.js";
import { AutoVerifier } from "../src/auto-verifier.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test("accepts a normal repo URL", () => {
  assertSafeRepoUrl("https://github.com/Varun-ai07/COVENANT");
});

test("rejects a URL with a command-substitution payload", () => {
  assert.throws(() => assertSafeRepoUrl("https://github.com/a/b$(touch /tmp/covenant-pwned)"));
});

test("rejects a URL with a backtick payload", () => {
  assert.throws(() => assertSafeRepoUrl("https://github.com/a/b`id`"));
});

test("rejects a URL with a query or fragment appended", () => {
  assert.throws(() => assertSafeRepoUrl("https://github.com/a/b?x=1"));
  assert.throws(() => assertSafeRepoUrl("https://github.com/a/b;rm -rf /"));
});

test("cloneRepo with an injection URL never runs the payload", async () => {
  const marker = "/tmp/covenant-pwned";
  if (existsSync(marker)) rmSync(marker, { force: true });
  await assert.rejects(() => cloneRepo("https://github.com/a/b$(touch /tmp/covenant-pwned)"));
  assert.equal(existsSync(marker), false, "the payload executed on the verifier host");
});

test("checkBuild scores a failing build as a failure, not 100", () => {
  const dir = mkdtempSync(join(tmpdir(), "covenant-buildcheck-"));
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "worker-deliverable", scripts: { build: "exit 1" } })
    );
    const av = new AutoVerifier({ rpcUrl: "http://127.0.0.1:1", pollIntervalMs: 60000, maxConcurrent: 1 });
    const result = (av as unknown as { checkBuild: (d: string) => { passed: boolean; score: number } }).checkBuild(dir);
    assert.equal(result.score, 50, `a failing build scored ${result.score}`);
    assert.equal(result.passed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkBuild gives 100 only when the build script actually exits 0", () => {
  const dir = mkdtempSync(join(tmpdir(), "covenant-buildcheck-ok-"));
  try {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "worker-deliverable", scripts: { build: "exit 0" } })
    );
    const av = new AutoVerifier({ rpcUrl: "http://127.0.0.1:1", pollIntervalMs: 60000, maxConcurrent: 1 });
    const result = (av as unknown as { checkBuild: (d: string) => { passed: boolean; score: number } }).checkBuild(dir);
    assert.equal(result.score, 100);
    assert.equal(result.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkBuild does not award 100 for a package.json with no build script", () => {
  const dir = mkdtempSync(join(tmpdir(), "covenant-buildcheck-none-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "worker-deliverable" }));
    const av = new AutoVerifier({ rpcUrl: "http://127.0.0.1:1", pollIntervalMs: 60000, maxConcurrent: 1 });
    const result = (av as unknown as { checkBuild: (d: string) => { passed: boolean; score: number } }).checkBuild(dir);
    assert.equal(result.score, 50, `empty package.json scored ${result.score}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}\n      ${(err as Error).message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} checks passed`);
if (failed > 0) process.exit(1);
