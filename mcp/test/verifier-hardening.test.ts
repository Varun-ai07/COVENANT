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
import { assertSafeRepoUrl, cloneRepo, scoreRepository, type VerificationResult } from "../src/lib/verify.js";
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

test("cloneRepo with an injection URL never runs the payload", () => {
  const marker = "/tmp/covenant-pwned";
  if (existsSync(marker)) rmSync(marker, { force: true });
  // cloneRepo validates synchronously and throws before spawning anything, so
  // this is assert.throws. The old assert.rejects waited for a promise that was
  // never returned and failed on the sync throw instead of on the payload.
  assert.throws(() => cloneRepo("https://github.com/a/b$(touch /tmp/covenant-pwned)"));
  assert.equal(existsSync(marker), false, "the payload executed on the verifier host");
});

/**
 * The build gate lives in scoreRepository (lib/verify.ts), not on AutoVerifier:
 * AutoVerifier is the polling loop that calls the verifier. These three tests
 * used to reach for `av.checkBuild`, a method that no longer exists, so they
 * failed on a TypeError and proved nothing. They now drive the real gate.
 */
function buildGate(result: VerificationResult) {
  const gate = result.gates.find((g) => g.id === "build");
  assert.ok(gate, `no build gate; got ${result.gates.map((g) => g.id).join(", ")}`);
  return gate;
}

async function scoreFixture(pkg: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "covenant-buildcheck-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    return await scoreRepository(dir, { install: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a failing build fails the build gate and cannot reach the pass band", async () => {
  const result = await scoreFixture({ name: "worker-deliverable", scripts: { build: "exit 1" } });
  const gate = buildGate(result);
  assert.equal(gate.passed, false, `a failing build passed the gate: ${gate.detail}`);
  assert.match(gate.detail, /exit 1/, `the detail does not name the failing build: ${gate.detail}`);
  assert.notEqual(result.verdict, "pass", `a failing build was reported as ${result.verdict}`);
});

test("a build script that exits 0 passes the build gate", async () => {
  const result = await scoreFixture({ name: "worker-deliverable", scripts: { build: "exit 0" } });
  const gate = buildGate(result);
  assert.equal(gate.passed, true, `a successful build failed the gate: ${gate.detail}`);
  assert.match(gate.detail, /exit 0/);
});

test("a package.json with no build script does not pass the build gate", async () => {
  const result = await scoreFixture({ name: "worker-deliverable" });
  const gate = buildGate(result);
  assert.equal(gate.passed, false, "a repository with nothing to build passed the build gate");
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
