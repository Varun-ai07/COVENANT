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
import { AutoVerifier, assertSubmissionCoherent, verdictDecision } from "../src/auto-verifier.js";
import { recordDeliverable, deliverableHashOf, resolveAttestedDeliverable } from "../src/lib/deliverable.js";
import { BASE_SEPOLIA_ADDRESSES } from "../src/shared-types.js";
import { runIsolated } from "../src/lib/sandbox.js";

// Every check is a node:test subtest, so the runner emits one TAP line per check
// with the name it already had. `node --test` is the form the verifier executes;
// a chain of `tsx test/x.test.ts && ...` is a loader, not a runner, so the engine
// refused to run it at all.
import { test as nodeTest } from "node:test";

const test = (name: string, fn: () => void | Promise<void>, skipWhy?: string) => {
  nodeTest(name, skipWhy ? { skip: skipWhy } : {}, async () => {
    await fn();
  });
};

// The package is tested two ways: inside the monorepo, and alone, the way the
// verifier scores a materialised commit:mcp. A check that needs a sibling
// package has to say it was skipped rather than fail, or a stranger's run dies
// on our layout instead of on their code.
const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = join(PKG_ROOT, "..");
const sibling = (...parts: string[]) => join(REPO_ROOT, ...parts);
const present = (path: string) => existsSync(path);
const skip = (name: string, why: string) => {
  nodeTest(name, { skip: why }, () => {});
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

test("cloneRepo with an injection URL never runs the payload", async () => {
  const marker = "/tmp/covenant-pwned";
  if (existsSync(marker)) rmSync(marker, { force: true });
  // cloneRepo is async now, but the refusal still has to happen before anything
  // runs: the URL is validated first and the payload never executes.
  await assert.rejects(() => cloneRepo("https://github.com/a/b$(touch /tmp/covenant-pwned)"));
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

// ── verdict replacement ──────────────────────────────────────
// A recorded verdict below the bar must not make an honest task unsolvable, and
// a passing verdict must never be lowered.
test("a below-bar verdict is replaced by a higher score", () => {
  assert.equal(verdictDecision(39, 70, 88), "record");
});
test("a below-bar verdict is not replaced by a lower or equal score", () => {
  assert.equal(verdictDecision(39, 70, 35), "keep-higher");
  assert.equal(verdictDecision(39, 70, 39), "keep-higher");
});
test("a passing verdict is never replaced, even by a higher score", () => {
  assert.equal(verdictDecision(88, 70, 95), "keep-passing");
  // A score that clears the bar it was recorded against but not the pass line is
  // not "passing": 70 recorded at 70 releases nothing, so the verifier must record
  // the 99 rather than keep a verdict the escrow refuses. This is the re-score
  // path; its escrow side is proved in contracts/scripts/prove-money-fixes.cjs
  // ("item 1b").
  assert.equal(verdictDecision(70, 70, 99), "record");
  // And the pass line itself is still never lowered.
  assert.equal(verdictDecision(80, 70, 99), "keep-passing");
});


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
const attestedUrl = "https://github.com/worker/delivered";
const commitA = "a".repeat(40);
const attestationA = `covenant://repo?url=${encodeURIComponent(attestedUrl)}&commit=${commitA}`;

test("the attested commit is the one that gets scored", () => {
  recordDeliverable(9_001, attestationA);
  const resolved = resolveAttestedDeliverable(9_001n, deliverableHashOf(attestationA));
  assert.equal(resolved.commit, commitA);
  assert.equal(resolved.repoUrl, attestedUrl);
});
test("a hash that is not the attestation's is refused", () => {
  recordDeliverable(9_002, attestationA);
  assert.throws(() => resolveAttestedDeliverable(9_002n, "0x" + "11".repeat(32)), /hashes to/);
});
test("an attestation with no commit is refused", () => {
  const noCommit = `covenant://repo?url=${encodeURIComponent(attestedUrl)}&commit=`;
  recordDeliverable(9_003, noCommit);
  assert.throws(() => resolveAttestedDeliverable(9_003n, deliverableHashOf(noCommit)), /carries no commit/);
});
test("a task with no attestation is refused", () => {
  assert.throws(() => resolveAttestedDeliverable(9_004n, "0x" + "22".repeat(32)), /no submission attestation/);
});

// ── one submission, two records, one truth ──────────────────
// The attestation is what the escrow's hash commits to; the submission index is
// how the verifier finds the repository. If they disagree, neither is preferred.
const coherentAttested = { repoUrl: "https://github.com/worker/delivered", commit: "b".repeat(40) };

test("matching records are coherent", () => {
  assert.doesNotThrow(() => assertSubmissionCoherent(1n, coherentAttested, coherentAttested.repoUrl));
});
test("a missing index entry is not a disagreement", () => {
  assert.doesNotThrow(() => assertSubmissionCoherent(1n, coherentAttested, undefined));
});
test("an index entry naming another repository is refused", () => {
  assert.throws(
    () => assertSubmissionCoherent(1n, coherentAttested, "https://github.com/worker/other"),
    /refusing to score either/
  );
});


// ── the harness reads the shipped deployment, not a stale table ──
// A live proof against the June deployment would look green and prove nothing.
const deploymentRecordPath = sibling("contracts", "v5", "deployed-addresses.baseSepolia.json");
const deploymentRecord = present(deploymentRecordPath)
  ? (JSON.parse(readFileSync(deploymentRecordPath, "utf-8")) as { contracts: Record<string, string>; verifier?: string })
  : null;
const noRecord = deploymentRecord ? undefined : "contracts/ is not beside this package";

test("every address the harness ships matches the deployment record", () => {
  const mismatched: string[] = [];
  for (const [name, address] of Object.entries(deploymentRecord!.contracts)) {
    const shipped = (BASE_SEPOLIA_ADDRESSES as Record<string, string | undefined>)[name];
    if (shipped && shipped.toLowerCase() !== String(address).toLowerCase()) {
      mismatched.push(`${name}: harness ${shipped} vs record ${address}`);
    }
  }
  assert.deepEqual(mismatched, [], `the harness ships addresses that are not the deployed ones: ${mismatched.join("; ")}`);
}, noRecord);

test("the escrow the harness uses is the one in the deployment record", () => {
  const shipped = (BASE_SEPOLIA_ADDRESSES as Record<string, string | undefined>).CovenantEscrow;
  assert.equal(shipped?.toLowerCase(), String(deploymentRecord!.contracts.CovenantEscrow).toLowerCase());
}, noRecord);


// ── no default escrow ───────────────────────────────────────
// A default that points at an older deployment is a green proof of the wrong
// contract. The bot refuses to run without an explicit address.
// The sibling is agents/lib/escrow-config.ts: TypeScript, with no compiled .js
// and no package.json in agents/ to build one. Pointing this guard at a .js that
// does not exist made it always true, so the three checks below skipped on every
// branch and in CI while the run read green - the one place "no default escrow"
// is executed was never executed. The path is the real file, and the module is
// loaded through tsx (already a devDependency) rather than a plain import.
const escrowConfigPath = sibling("agents", "lib", "escrow-config.ts");
const noEscrowConfig = present(escrowConfigPath) ? undefined : "agents/ is not beside this package";
type EscrowResolver = (env: NodeJS.ProcessEnv) => string;
type EscrowModule = { resolveEscrowAddress?: EscrowResolver; default?: { resolveEscrowAddress?: EscrowResolver } };
// Loaded inside the check body, not at module level: the sibling is optional, and
// a top-level await here would delay the rest of the registrations. tsx is
// imported here for the same reason - a package tested alone must still load.
const loadEscrowResolver = async (): Promise<EscrowResolver> => {
  const { tsImport } = await import("tsx/esm/api");
  const mod = (await tsImport(pathToFileURL(escrowConfigPath).href, import.meta.url)) as EscrowModule;
  // agents/ has no package.json, so the file compiles as CommonJS and the export
  // arrives under default. Accept either shape, and fail rather than skip if
  // neither is there: a guard that cannot find its subject is not a pass.
  const resolve = mod.resolveEscrowAddress ?? mod.default?.resolveEscrowAddress;
  assert.equal(typeof resolve, "function", "agents/lib/escrow-config.ts does not export resolveEscrowAddress");
  return resolve as EscrowResolver;
};

test("an unset escrow is refused", async () => {
  const resolveEscrowAddress = await loadEscrowResolver();
  assert.throws(() => resolveEscrowAddress({} as NodeJS.ProcessEnv), /COVENANT_ESCROW is not set/);
}, noEscrowConfig);
test("a malformed escrow is refused", async () => {
  const resolveEscrowAddress = await loadEscrowResolver();
  assert.throws(() => resolveEscrowAddress({ COVENANT_ESCROW: "0x1234" } as NodeJS.ProcessEnv), /not an address/);
}, noEscrowConfig);
test("a set escrow is used as given", async () => {
  const resolveEscrowAddress = await loadEscrowResolver();
  const addr = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";
  assert.equal(resolveEscrowAddress({ COVENANT_ESCROW: addr } as NodeJS.ProcessEnv), addr);
}, noEscrowConfig);
