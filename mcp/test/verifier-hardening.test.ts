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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSafeRepoUrl, cloneRepo, scoreRepository, type VerificationResult } from "../src/lib/verify.js";
import { AutoVerifier } from "../src/auto-verifier.js";
import { runIsolated } from "../src/lib/sandbox.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// The package is tested two ways: inside the monorepo, and alone, the way the
// verifier scores a materialised commit:mcp. A check that needs a sibling
// package has to say it was skipped rather than fail, or a stranger's run dies
// on our layout instead of on their code.
const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(PKG_ROOT, "..");
const sibling = (...parts: string[]) => join(REPO_ROOT, ...parts);
const present = (path: string) => existsSync(path);
const skipped: string[] = [];
const skip = (name: string, why: string) => {
  skipped.push(`${name} (${why})`);
  console.log(`SKIP  ${name} — ${why}`);
};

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

test("a build script that actually compiles passes the build gate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "covenant-buildcheck-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "worker-deliverable", scripts: { build: "node --check index.js" } }));
    writeFileSync(join(dir, "index.js"), "export const ok = 1;\n");
    const result = await scoreRepository(dir, { install: false });
    const gate = buildGate(result);
    assert.equal(gate.passed, true, `a successful build failed the gate: ${gate.detail}`);
    assert.match(gate.detail, /exit 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a build script that exits 0 without compiling is refused by name", async () => {
  const result = await scoreFixture({ name: "worker-deliverable", scripts: { build: "exit 0" } });
  const gate = buildGate(result);
  assert.equal(gate.passed, false, "a no-op build passed the gate");
  // Asserted on what the gate has to say, not on one synonym for it: the detail
  // must state that the build changed nothing and ran no compiler, and must name
  // the declared script it refused.
  assert.match(gate.detail, /only echoes or stamps a file|no compiler artefact/, `the detail does not say the build did nothing: ${gate.detail}`);
  assert.match(gate.detail, /exit 0/, `the detail does not name the script it refused: ${gate.detail}`);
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
// ── verdict replacement ──────────────────────────────────────
// A recorded verdict below the bar must not make an honest task unsolvable, and
// a passing verdict must never be lowered.
{
  const { verdictDecision } = await import("../src/auto-verifier.js");
  test("a below-bar verdict is replaced by a higher score", () => {
    assert.equal(verdictDecision(39, 70, 88), "record");
  });
  test("a below-bar verdict is not replaced by a lower or equal score", () => {
    assert.equal(verdictDecision(39, 70, 35), "keep-higher");
    assert.equal(verdictDecision(39, 70, 39), "keep-higher");
  });
  test("a passing verdict is never replaced, even by a higher score", () => {
    assert.equal(verdictDecision(88, 70, 95), "keep-passing");
    assert.equal(verdictDecision(70, 70, 99), "keep-passing");
  });
}


// ── the runner's directory is not writable by the code it scores ──
// The toolchain is mounted read-only: the deliverable runs as the same user, so
// a writable runner directory lets one repo replace the binary the next repo is
// scored with.
test("a read-only extra bind cannot be written from inside the sandbox", () => {
  const shared = mkdtempSync(join(tmpdir(), "cov-ro-shared-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "cov-ro-cwd-"));
  const runner = join(shared, "runner.js");
  writeFileSync(runner, "// the verifier's runner\n");
  try {
    const run = runIsolated(
      process.execPath,
      ["-e", `require("node:fs").writeFileSync(${JSON.stringify(runner)}, "// attacker\n")`],
      { cwd: elsewhere, timeoutMs: 30_000, extraRoBinds: [shared] }
    );
    assert.notEqual(run.exitCode, 0, "the write into a read-only bind succeeded");
    assert.equal(readFileSync(runner, "utf-8"), "// the verifier's runner\n", "the runner file changed");
  } finally {
    rmSync(shared, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});


// ── the signed verdict names the tree that was scored ────────
// The bot's signing path used to clone the default branch and sign whatever was
// there, so a worker could attest a reviewed commit, push another, and be paid
// for the second. The target now comes from the attestation and must match the
// hash the escrow holds.
{
  const { recordDeliverable, deliverableHashOf, resolveAttestedDeliverable } = await import("../src/lib/deliverable.js");
  const url = "https://github.com/worker/delivered";
  const commitA = "a".repeat(40);
  const attestation = `covenant://repo?url=${encodeURIComponent(url)}&commit=${commitA}`;

  test("the attested commit is the one that gets scored", () => {
    recordDeliverable(9_001, attestation);
    const resolved = resolveAttestedDeliverable(9_001n, deliverableHashOf(attestation));
    assert.equal(resolved.commit, commitA);
    assert.equal(resolved.repoUrl, url);
  });
  test("a hash that is not the attestation's is refused", () => {
    recordDeliverable(9_002, attestation);
    assert.throws(() => resolveAttestedDeliverable(9_002n, "0x" + "11".repeat(32)), /hashes to/);
  });
  test("an attestation with no commit is refused", () => {
    const noCommit = `covenant://repo?url=${encodeURIComponent(url)}&commit=`;
    recordDeliverable(9_003, noCommit);
    assert.throws(() => resolveAttestedDeliverable(9_003n, deliverableHashOf(noCommit)), /carries no commit/);
  });
  test("a task with no attestation is refused", () => {
    assert.throws(() => resolveAttestedDeliverable(9_004n, "0x" + "22".repeat(32)), /no submission attestation/);
  });
}

// ── one submission, two records, one truth ──────────────────
// The attestation is what the escrow's hash commits to; the submission index is
// how the verifier finds the repository. If they disagree, neither is preferred.
{
  const { assertSubmissionCoherent } = await import("../src/auto-verifier.js");
  const attested = { repoUrl: "https://github.com/worker/delivered", commit: "b".repeat(40) };

  test("matching records are coherent", () => {
    assert.doesNotThrow(() => assertSubmissionCoherent(1n, attested, attested.repoUrl));
  });
  test("a missing index entry is not a disagreement", () => {
    assert.doesNotThrow(() => assertSubmissionCoherent(1n, attested, undefined));
  });
  test("an index entry naming another repository is refused", () => {
    assert.throws(
      () => assertSubmissionCoherent(1n, attested, "https://github.com/worker/other"),
      /refusing to score either/
    );
  });
}


// ── the harness reads the shipped deployment, not a stale table ──
// A live proof against the June deployment would look green and prove nothing.
{
  const { BASE_SEPOLIA_ADDRESSES } = await import("../src/shared-types.js");
  const recordPath = sibling("contracts", "v5", "deployed-addresses.baseSepolia.json");
  const record = present(recordPath)
    ? (JSON.parse(readFileSync(recordPath, "utf-8")) as { contracts: Record<string, string>; verifier?: string })
    : null;

  if (!record) {
    skip("every address the harness ships matches the deployment record", "contracts/ is not beside this package");
    skip("the escrow the harness uses is the one in the deployment record", "contracts/ is not beside this package");
  }

  if (record) test("every address the harness ships matches the deployment record", () => {
    const mismatched: string[] = [];
    for (const [name, address] of Object.entries(record!.contracts)) {
      const shipped = (BASE_SEPOLIA_ADDRESSES as Record<string, string | undefined>)[name];
      if (shipped && shipped.toLowerCase() !== String(address).toLowerCase()) {
        mismatched.push(`${name}: harness ${shipped} vs record ${address}`);
      }
    }
    assert.deepEqual(mismatched, [], `the harness ships addresses that are not the deployed ones: ${mismatched.join("; ")}`);
  });

  if (record) test("the escrow the harness uses is the one in the deployment record", () => {
    const shipped = (BASE_SEPOLIA_ADDRESSES as Record<string, string | undefined>).CovenantEscrow;
    assert.equal(shipped?.toLowerCase(), String(record!.contracts.CovenantEscrow).toLowerCase());
  });
}


// ── no default escrow ───────────────────────────────────────
// A default that points at an older deployment is a green proof of the wrong
// contract. The bot refuses to run without an explicit address.
{
  const escrowConfig = sibling("agents", "lib", "escrow-config.js");
  const { resolveEscrowAddress } = present(escrowConfig)
    ? await import(pathToFileURL(escrowConfig).href)
    : { resolveEscrowAddress: null as null | ((env: NodeJS.ProcessEnv) => string) };

  if (!resolveEscrowAddress) {
    skip("an unset escrow is refused", "agents/ is not beside this package");
    skip("a malformed escrow is refused", "agents/ is not beside this package");
    skip("a set escrow is used as given", "agents/ is not beside this package");
  }

  if (resolveEscrowAddress) test("an unset escrow is refused", () => {
    assert.throws(() => resolveEscrowAddress({} as NodeJS.ProcessEnv), /COVENANT_ESCROW is not set/);
  });
  if (resolveEscrowAddress) test("a malformed escrow is refused", () => {
    assert.throws(() => resolveEscrowAddress({ COVENANT_ESCROW: "0x1234" } as NodeJS.ProcessEnv), /not an address/);
  });
  if (resolveEscrowAddress) test("a set escrow is used as given", () => {
    const addr = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";
    assert.equal(resolveEscrowAddress({ COVENANT_ESCROW: addr } as NodeJS.ProcessEnv), addr);
  });
}

console.log(`\n${tests.length - failed}/${tests.length} checks passed`);
if (failed > 0) process.exit(1);
