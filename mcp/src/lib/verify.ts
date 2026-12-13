/**
 * COVENANT verifier — the score that decides whether escrow money moves.
 *
 * The escrow releases a worker's payment only on a verifier-signed verdict at or
 * above `VERDICT_THRESHOLD`. That makes this file the last thing between a
 * stranger's repository and someone else's money, so the score has to answer one
 * question honestly: did this deliverable actually build and run real tests?
 *
 * The previous scoring was an unweighted average of nine static checks, all of
 * them greps. Measured on 2026-12-13 that put a README-only repository at 68 and
 * octocat/Hello-World at 68, two points under the 70 gate, while the protocol's
 * own repository scored 81. A junk deliverable was one cosmetic point per check
 * away from being paid, and a repository with no tests at all could clear the bar
 * on structure and documentation points.
 *
 * This version scores in two layers:
 *
 *   1. GATES (hard, binary). The deliverable must build, a declared test command
 *      must execute, the executed tests must pass, the suite must contain real
 *      assertions, the repository must contain real logic, and the tests must
 *      touch the repository's own code. Failing any gate drops the repository
 *      into the fail band. Gates are never averaged away: no amount of
 *      documentation or clean structure buys a missing test suite.
 *
 *   2. SIGNALS (weighted, capped). Only a repository that cleared every gate is
 *      ranked, inside the 80-100 pass band, on how much executed work it carries
 *      (hard to fake) and on structure, documentation, security and hygiene
 *      (soft, and capped at 20 points together).
 *
 * The score is therefore a band code, not a linear quality measure:
 *
 *   0-39   fail band     a gate failed; the deliverable did not prove itself
 *   40-69  undetermined  the verifier could not decide (infrastructure, quick
 *                        depth); a human looks, nothing releases automatically
 *   80-100 pass band     every gate passed; signals rank it within the band
 *
 * Everything the deliverable controls runs inside lib/sandbox.ts: an empty
 * environment (no key), no network, a hard wall-clock timeout, and only the
 * cloned tree writable. Fetching inputs (git clone, dependency resolution) is the
 * one network-bearing phase; it runs with a scrubbed environment and never
 * executes deliverable code (npm --ignore-scripts, no package build backends).
 */
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "fs";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { dirname, extname, join, resolve } from "path";
import { loadStore, saveStore } from "./store.js";
import { VERDICT_THRESHOLD, classifyScore } from "./verdict.js";
import { runIsolated, sandboxAvailable } from "./sandbox.js";

const IPFS_GATEWAYS = [
  "https://gateway.pinata.cloud/ipfs",
  "https://ipfs.io/ipfs",
  "https://cloudflare-ipfs.com/ipfs",
];

function isIpfsCid(s: string): boolean {
  return /^Qm[1-9A-HJ-NP-Za-km-z]{44,}/.test(s) ||
    /^(bafy[a-zA-Z2-7]{52,})/.test(s) ||
    /^(b[ae][a-zA-Z2-7]{50,})/.test(s);
}

function isGithubUrl(s: string): boolean {
  return /^https:\/\/(github\.com|gitlab\.com|bitbucket\.org)\//.test(s);
}

async function fetchIpfsContent(cid: string, timeoutMs = 15000): Promise<string | null> {
  for (const gateway of IPFS_GATEWAYS) {
    try {
      const url = `${gateway}/${cid}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const resp = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const contentType = resp.headers.get("content-type") || "";
      if (contentType.includes("json") || contentType.includes("text")) {
        return await resp.text();
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      return buf.toString("base64");
    } catch { continue; }
  }
  return null;
}

/**
 * IPFS deliverables are a single document, not a repository: there is nothing to
 * build and no suite to run, so this path cannot use the gate engine. It keeps
 * its own format/size/structure weighting and can never score into the pass band
 * above 69 — a document cannot prove it works.
 */
async function verifyIpfsDeliverable(cid: string, requirements: string): Promise<VerificationResult> {
  const checks: CheckResult[] = [];

  const content = await fetchIpfsContent(cid);

  let formatScore = 0;
  const formatIssues: string[] = [];
  if (content === null) {
    formatIssues.push("Could not fetch content from IPFS gateways");
    formatScore = 0;
  } else {
    let parsed = false;
    try { JSON.parse(content); parsed = true; } catch { /* not JSON */ }
    if (parsed) {
      formatScore = 85;
    } else if (content.length > 100) {
      formatScore = 70;
    } else {
      formatIssues.push("Content too short or empty");
      formatScore = 30;
    }
  }
  checks.push({
    dimension: "format_compliance",
    score: formatScore,
    details: content ? `Fetched ${content.length} chars from IPFS` : "Fetch failed",
    issues: formatIssues,
    passed: formatScore >= 70,
  });

  let sizeScore = 100;
  const sizeIssues: string[] = [];
  if (content) {
    const sizeKB = Buffer.byteLength(content) / 1024;
    if (sizeKB < 1) {
      sizeIssues.push("Content is very small (<1KB)");
      sizeScore = 30;
    } else if (sizeKB > 5000) {
      sizeIssues.push(`Content is very large (${(sizeKB / 1024).toFixed(1)}MB)`);
      sizeScore = 50;
    }
  } else {
    sizeScore = 0;
  }
  checks.push({
    dimension: "content_size",
    score: sizeScore,
    details: content ? `${(Buffer.byteLength(content) / 1024).toFixed(1)}KB` : "N/A",
    issues: sizeIssues,
    passed: sizeScore >= 70,
  });

  let metaScore = 0;
  const metaIssues: string[] = [];
  if (content) {
    try {
      const obj = JSON.parse(content);
      const keys = Object.keys(obj);
      if (keys.length === 0) {
        metaIssues.push("JSON object has no keys");
        metaScore = 20;
      } else {
        metaScore = 95;
        if (!obj.title && !obj.name && !obj.description) {
          metaIssues.push("No title/name/description fields");
          metaScore -= 15;
        }
      }
    } catch {
      metaScore = 50;
      metaIssues.push("Not JSON — cannot validate structure");
    }
  }
  checks.push({
    dimension: "metadata_structure",
    score: metaScore,
    details: content ? "Structure analysis" : "N/A",
    issues: metaIssues,
    passed: metaScore >= 70,
  });

  const weights: Record<string, number> = {
    format_compliance: 0.5,
    content_size: 0.2,
    metadata_structure: 0.3,
  };
  let totalScore = 0;
  for (const check of checks) {
    totalScore += check.score * (weights[check.dimension] || 0.3);
  }
  // A document is not a deliverable with a build and a suite: it is capped in the
  // undetermined band so it can never release money on its own.
  const raw = Math.round(totalScore);
  const score = Math.min(raw, INCONCLUSIVE_BAND_MAX);
  const band: ScoreBand = score >= VERDICT_THRESHOLD ? "pass" : score >= FAIL_BAND_MAX + 1 ? "inconclusive" : "fail";
  const verdict: "pass" | "fail" | "partial" = band === "pass" ? "pass" : band === "inconclusive" ? "partial" : "fail";

  const summary = `IPFS CID: ${cid}. Score: ${score}/100 (${band}; a document cannot prove a build or a suite). ${requirements}`;
  const recommendations: string[] = [];
  for (const check of checks) {
    if (!check.passed) {
      recommendations.push(`Improve ${check.dimension}: ${check.issues[0] || "needs work"}`);
    }
  }

  const report = { checks, score, verdict, summary, recommendations, timestamp: Date.now() };
  const evidenceHash = createHash("sha256").update(JSON.stringify(report)).digest("hex");

  const result: VerificationResult = {
    score,
    verdict,
    band,
    gates: [],
    signals: [],
    checks,
    summary,
    recommendations,
    evidenceHash,
    engineVersion: ENGINE_VERSION,
    repoUrl: cid,
    commit: null,
    metrics: { kind: "ipfs-document" },
    timestamp: Date.now(),
  };

  if (verdict === "partial") {
    addToReviewQueue(result, `ipfs-${Date.now()}`, "ipfs-auto-verify");
  }

  return result;
}

// ─── Types ───────────────────────────────────────────────────

export interface CheckResult {
  dimension: string;
  score: number;
  details: string;
  issues: string[];
  passed: boolean;
}

/** 0-39 fail, 40-69 undetermined, 80-100 pass. See the file header. */
export type ScoreBand = "fail" | "inconclusive" | "pass";

export interface GateReport {
  id: string;
  passed: boolean;
  /** Partial credit this gate contributes to the fail band. Never above FAIL_BAND_MAX in total. */
  weight: number;
  detail: string;
  /** Why it failed, in the words the client and the worker will read. */
  reason?: string;
}

export interface SignalReport {
  id: string;
  points: number;
  max: number;
  detail: string;
}

export interface VerificationResult {
  score: number;
  verdict: "pass" | "fail" | "partial";
  band: ScoreBand;
  gates: GateReport[];
  signals: SignalReport[];
  checks: CheckResult[];
  summary: string;
  recommendations: string[];
  evidenceHash: string;
  engineVersion: string;
  repoUrl: string;
  /** The commit actually scored, resolved from the clone. Null when unknown. */
  commit: string | null;
  metrics: Record<string, number | string | boolean>;
  /** Set when the verifier could not decide, so the band is "inconclusive". */
  inconclusiveReason?: string;
  timestamp: number;
}

export interface ScoreOptions {
  repoUrl?: string;
  requirements?: string;
  commit?: string;
  depth?: "quick" | "standard" | "deep";
  /** Install dependencies before building. Off for fixtures that ship none. */
  install?: boolean;
}

// ─── Policy ──────────────────────────────────────────────────

/** Bump whenever a change here could move a score. It is part of the evidence hash. */
export const ENGINE_VERSION = "covenant-verifier/3.0.0";

const FAIL_BAND_MAX = 39;
const INCONCLUSIVE_BAND_MIN = 40;
const INCONCLUSIVE_BAND_MAX = 69;
const INCONCLUSIVE_SCORE = 45;
const PASS_BAND_MIN = 80;

/**
 * Gate credit, in the fail band only. The weights add up to 39 so that even the
 * most gate-passing junk repository cannot reach the undetermined band, let alone
 * the release threshold.
 */
const GATE_WEIGHTS = {
  build: 12,
  tests_execute: 12,
  assertions: 6,
  code_substance: 5,
  test_substance: 4,
} as const;

/**
 * Floors a real suite clears and junk does not.
 *
 * ASSERTION_FLOOR = 12: every good case in verifier/calibration/ carries at least
 * 240 real assertions and every junk case carries 0 (or a handful of `assert
 * true` lines that are filtered out). 12 sits far below the smallest genuine
 * suite and far above anything a stub can produce without writing tests.
 *
 * EXECUTED_TEST_FLOOR = 3: one executed test is an accident; three is a suite.
 *
 * SOURCE_LOC_FLOOR = 60: below this there is no logic to review, whatever the
 * tests assert.
 */
const ASSERTION_FLOOR = 12;
const EXECUTED_TEST_FLOOR = 3;
const SOURCE_LOC_FLOOR = 60;

const CLONE_TIMEOUT_MS = 120_000;
const INSTALL_TIMEOUT_MS = 240_000;
const BUILD_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 300_000;

/** Shared package caches. They change how fast a run is, never what it installs. */
const CACHE_ROOT = join(tmpdir(), "covenant-verify-cache");

// ─── Clone ───────────────────────────────────────────────────

/**
 * Reject anything that is not a plain HTTPS GitHub/GitLab/Bitbucket repo URL.
 *
 * The previous check was an unanchored `test()`, so `https://github.com/a/b$(cmd)`
 * matched on its prefix and the payload was then interpolated into a shell
 * command. Anchoring is not the real defence any more (cloneRepo no longer uses
 * a shell), but a URL with shell metacharacters is never a repo URL and should
 * be refused loudly.
 */
const REPO_URL_RE = /^https:\/\/(github\.com|gitlab\.com|bitbucket\.org)\/[\w.\-]+\/[\w.\-]+$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;

export function assertSafeRepoUrl(url: string): void {
  if (typeof url !== "string" || !REPO_URL_RE.test(url)) {
    throw new Error(`Invalid repo URL. Only HTTPS GitHub/GitLab/Bitbucket URLs allowed.`);
  }
}

/**
 * Clone a repository, optionally at an exact commit.
 *
 * With a commit the tree is pinned: `git init` + `fetch --depth 1 <url> <sha>`
 * fetches exactly that object, so the same (url, commit) pair scores the same
 * tree every time. Without one, the default branch tip is used and the resolved
 * commit is recorded in the evidence instead.
 */
export function cloneRepo(url: string, commit?: string): string {
  assertSafeRepoUrl(url);
  if (commit !== undefined && !COMMIT_RE.test(commit)) {
    throw new Error(`Invalid commit: expected a 7-40 character hex sha`);
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "covenant-verify-"));
  const env = networkEnv(tmpDir);
  const git = (args: string[]) => {
    const run = spawnSync("git", args, {
      timeout: CLONE_TIMEOUT_MS,
      env,
      stdio: "pipe",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (run.error) throw run.error;
    if (run.status !== 0) {
      const err = run.stderr ? run.stderr.toString().slice(0, 500) : "";
      throw new Error(`git ${args[0]} failed (${run.status}): ${err}`);
    }
    return run.stdout ? run.stdout.toString() : "";
  };

  if (commit) {
    git(["init", "-q", tmpDir]);
    git(["-C", tmpDir, "fetch", "--depth", "1", url, commit]);
    git(["-C", tmpDir, "checkout", "-q", "--detach", "FETCH_HEAD"]);
  } else {
    git(["clone", "--depth", "1", "--single-branch", url, tmpDir]);
  }
  return tmpDir;
}

function resolveHeadCommit(dir: string): string | null {
  try {
    const run = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { stdio: "pipe", timeout: 15000 });
    if (run.status !== 0) return null;
    const sha = (run.stdout || "").toString().trim();
    return COMMIT_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

// ─── Main Verification ───────────────────────────────────────

export async function verifyProject(
  repoUrl: string,
  requirements: string,
  depth: "quick" | "standard" | "deep" = "standard",
  options: { commit?: string } = {}
): Promise<VerificationResult> {
  // IPFS CID short-circuit: verify content directly without git clone
  if (isIpfsCid(repoUrl) && !isGithubUrl(repoUrl)) {
    return verifyIpfsDeliverable(repoUrl, requirements);
  }

  const repoDir = await cloneRepo(repoUrl, options.commit);
  try {
    const result = scoreRepository(repoDir, { repoUrl, requirements, commit: options.commit, depth });
    if (result.verdict === "partial") {
      addToReviewQueue(result, `verify-${Date.now()}`, "auto-verify");
    }
    return result;
  } finally {
    try {
      rmSync(repoDir, { recursive: true, force: true });
    } catch { /* best-effort cleanup */ }
  }
}

/**
 * Score an already-materialised tree. No clone, no network beyond dependency
 * resolution, so the calibration corpus can score a fixture directory directly.
 */
export function scoreRepository(dir: string, options: ScoreOptions = {}): VerificationResult {
  const depth = options.depth ?? "standard";
  const requirements = options.requirements ?? "";
  const repoUrl = options.repoUrl ?? dir;

  const files = walk(dir);
  const testFiles = files.filter((f) => isTestFile(f));
  const sourceFiles = files.filter((f) => isSourceFile(f) && !isTestFile(f));

  const metrics: Record<string, number | string | boolean> = {
    files: files.length,
    source_files: sourceFiles.length,
    test_files: testFiles.length,
    source_loc: countLogicLines(dir, sourceFiles),
    test_loc: countLogicLines(dir, testFiles),
    assertions: 0,
    trivial_assertions: 0,
    test_cases: 0,
    empty_test_files: 0,
    coupled_test_files: 0,
    executed_tests: 0,
    failed_tests: 0,
    ecosystem: "none",
    sandbox: sandboxAvailable() ? "bwrap" : "process",
  };

  // ── static analysis: assertions, structure, coupling ──────
  let assertions = 0;
  let trivial = 0;
  let testCases = 0;
  let emptyTestFiles = 0;
  let coupledTestFiles = 0;
  const staticIssues: string[] = [];

  for (const file of testFiles) {
    const content = readText(join(dir, file));
    if (content === null) continue;
    const counted = countAssertions(content);
    assertions += counted.real;
    trivial += counted.trivial;
    testCases += countTestCases(content);
    if (codeLineCount(content) < 3) {
      emptyTestFiles++;
      staticIssues.push(`Empty test file: ${rel(dir, file)}`);
    }
    if (isCoupled(dir, file, content)) coupledTestFiles++;
  }

  metrics.assertions = assertions;
  metrics.trivial_assertions = trivial;
  metrics.test_cases = testCases;
  metrics.empty_test_files = emptyTestFiles;
  metrics.coupled_test_files = coupledTestFiles;

  const sourceLoc = metrics.source_loc as number;

  // ── execution: install, build, test ───────────────────────
  const plan = detectPlan(dir, files, options.install !== false);
  metrics.ecosystem = plan.ecosystem;

  let environmentError: string | null = null;
  let build: GateReport;
  let tests: GateReport;
  let executed = 0;
  let failedTests = 0;
  let buildOutput = "";
  let testOutput = "";

  if (depth === "quick") {
    environmentError =
      "quick depth runs no build and no tests, so nothing here proves the deliverable works";
    build = {
      id: "build",
      passed: false,
      weight: GATE_WEIGHTS.build,
      detail: "not run at quick depth",
      reason: "quick depth does not build the deliverable",
    };
    tests = {
      id: "tests_execute",
      passed: false,
      weight: GATE_WEIGHTS.tests_execute,
      detail: "not run at quick depth",
      reason: "quick depth does not run the deliverable's tests",
    };
  } else {
    for (const step of plan.install) {
      const run = runWithNetwork(step, INSTALL_TIMEOUT_MS);
      if (!run.ok) {
        environmentError = `dependency install failed (${step.cmd} ${step.args.join(" ")} exit ${run.exitCode})`;
        break;
      }
    }

    if (plan.build) {
      const run = runInSandbox(plan.build, BUILD_TIMEOUT_MS);
      buildOutput = `${run.stdout}\n${run.stderr}`;
      build = {
        id: "build",
        passed: run.ok && !run.timedOut,
        weight: GATE_WEIGHTS.build,
        detail: `${plan.build.cmd} ${plan.build.args.join(" ")} -> exit ${run.exitCode}${run.timedOut ? " (timed out)" : ""}`,
        reason: run.ok ? undefined : firstFailure(buildOutput) || "the build did not exit 0",
      };
    } else {
      build = {
        id: "build",
        passed: false,
        weight: GATE_WEIGHTS.build,
        detail: "no build step and no compile step found",
        reason: "nothing in the repository can be built or compiled, so a build cannot be proven",
      };
    }

    if (plan.test) {
      const run = runInSandbox(plan.test, TEST_TIMEOUT_MS);
      testOutput = `${run.stdout}\n${run.stderr}`;
      const tally = tallyTests(testOutput, plan.family);
      executed = tally.executed;
      failedTests = tally.failed;
      metrics.executed_tests = executed;
      metrics.failed_tests = failedTests;
      const ran = executed > 0;
      const passed = run.ok && !run.timedOut && failedTests === 0 && ran;
      tests = {
        id: "tests_execute",
        passed,
        weight: GATE_WEIGHTS.tests_execute,
        detail: `${plan.test.cmd} ${plan.test.args.join(" ")} -> exit ${run.exitCode}, ${executed} executed, ${failedTests} failed${run.timedOut ? ", timed out" : ""}`,
        reason: passed
          ? undefined
          : !ran
            ? "the test command exited without running a single test"
            : failedTests > 0
              ? `${failedTests} executed tests failed`
              : firstFailure(testOutput) || "the test command did not exit 0",
      };
    } else {
      tests = {
        id: "tests_execute",
        passed: false,
        weight: GATE_WEIGHTS.tests_execute,
        detail: "no test command found",
        reason: "the repository declares no test command, so no test was executed",
      };
    }
  }

  // ── gates ─────────────────────────────────────────────────
  const gates: GateReport[] = [build, tests];

  gates.push({
    id: "assertions",
    passed: assertions >= ASSERTION_FLOOR && executed >= EXECUTED_TEST_FLOOR,
    weight: GATE_WEIGHTS.assertions,
    detail: `${assertions} real assertions (${trivial} trivial filtered), ${executed} executed tests`,
    reason:
      assertions >= ASSERTION_FLOOR && executed >= EXECUTED_TEST_FLOOR
        ? undefined
        : assertions < ASSERTION_FLOOR
          ? `only ${assertions} real assertions in the suite, floor is ${ASSERTION_FLOOR}`
          : `only ${executed} tests executed, floor is ${EXECUTED_TEST_FLOOR}`,
  });

  gates.push({
    id: "code_substance",
    passed: sourceLoc >= SOURCE_LOC_FLOOR && sourceFiles.length >= 2,
    weight: GATE_WEIGHTS.code_substance,
    detail: `${sourceLoc} logic lines across ${sourceFiles.length} source files`,
    reason:
      sourceLoc >= SOURCE_LOC_FLOOR && sourceFiles.length >= 2
        ? undefined
        : `only ${sourceLoc} logic lines in ${sourceFiles.length} source files, floor is ${SOURCE_LOC_FLOOR} lines in 2 files`,
  });

  const couplingRatio = testFiles.length > 0 ? coupledTestFiles / testFiles.length : 0;
  // A stray empty test file in a large suite is a smell; a suite made of them is
  // the fraud. The ratio is what the gate reads, and empty files never count
  // toward the assertion floor in the first place.
  const emptyRatio = testFiles.length > 0 ? emptyTestFiles / testFiles.length : 1;
  gates.push({
    id: "test_substance",
    passed:
      testFiles.length > 0 &&
      emptyRatio <= 0.2 &&
      testCases >= EXECUTED_TEST_FLOOR &&
      couplingRatio >= 0.5,
    weight: GATE_WEIGHTS.test_substance,
    detail: `${testFiles.length} test files, ${emptyTestFiles} empty, ${testCases} test cases, ${coupledTestFiles} touch the repo's own code (${Math.round(couplingRatio * 100)}%)`,
    reason: (() => {
      if (testFiles.length === 0) return "no test files anywhere in the tree";
      if (emptyRatio > 0.2)
        return `${emptyTestFiles} of ${testFiles.length} test files contain no code`;
      if (testCases < EXECUTED_TEST_FLOOR) return `only ${testCases} test cases declared`;
      if (couplingRatio < 0.5)
        return `only ${coupledTestFiles} of ${testFiles.length} test files reference the repository's own code`;
      return undefined;
    })(),
  });

  const gatesPassed = gates.every((g) => g.passed);

  // ── signals: only meaningful inside the pass band ─────────
  const signals: SignalReport[] = [
    {
      id: "test_volume",
      points: round1(6 * logRatio(executed, 400)),
      max: 6,
      detail: `${executed} executed tests`,
    },
    {
      id: "assertion_volume",
      points: round1(4 * logRatio(assertions, 2000)),
      max: 4,
      detail: `${assertions} real assertions`,
    },
    structureSignal(dir, files, testFiles, sourceFiles),
    documentationSignal(dir),
    securitySignal(dir, files),
    hygieneSignal(dir),
  ];
  const signalTotal = round1(signals.reduce((sum, s) => sum + s.points, 0));
  metrics.signal_points = signalTotal;

  // ── band and score ────────────────────────────────────────
  let band: ScoreBand;
  let score: number;
  if (environmentError) {
    band = "inconclusive";
    score = INCONCLUSIVE_SCORE;
  } else if (gatesPassed) {
    band = "pass";
    score = Math.max(PASS_BAND_MIN, Math.min(100, PASS_BAND_MIN + Math.round(signalTotal)));
  } else {
    band = "fail";
    score = Math.max(
      0,
      Math.min(FAIL_BAND_MAX, gates.filter((g) => g.passed).reduce((sum, g) => sum + g.weight, 0))
    );
  }

  const verdict: "pass" | "fail" | "partial" =
    band === "pass" ? "pass" : band === "inconclusive" ? "partial" : "fail";

  // The number and the verdict must never disagree with the on-chain threshold.
  const classified = classifyScore(score, VERDICT_THRESHOLD);
  if (classified !== verdict) {
    throw new Error(
      `verifier invariant broken: band ${band} scored ${score} but classifyScore says "${classified}"`
    );
  }

  const checks = toChecks(gates, signals);
  const summary = buildSummary({ score, band, gates, signals, requirements, executed, assertions });
  const recommendations = buildRecommendations(gates, signals, staticIssues);

  // Deterministic: no timestamp, no clock, no absolute temp path. The same tree
  // under the same engine version produces the same hash on every run.
  const evidenceHash = createHash("sha256")
    .update(
      canonicalJson({
        engine: ENGINE_VERSION,
        repoUrl,
        commit: resolveHeadCommit(dir) ?? options.commit ?? null,
        score,
        band,
        gates,
        signals,
        metrics,
      })
    )
    .digest("hex");

  return {
    score,
    verdict,
    band,
    gates,
    signals,
    checks,
    summary,
    recommendations,
    evidenceHash,
    engineVersion: ENGINE_VERSION,
    repoUrl,
    commit: resolveHeadCommit(dir) ?? options.commit ?? null,
    metrics,
    ...(environmentError ? { inconclusiveReason: environmentError } : {}),
    timestamp: Date.now(),
  };
}

// ─── Gates to the legacy check shape ─────────────────────────

function toChecks(gates: GateReport[], signals: SignalReport[]): CheckResult[] {
  const gateChecks: CheckResult[] = gates.map((g) => ({
    dimension: g.id,
    score: g.passed ? 100 : 0,
    details: g.detail,
    issues: g.reason ? [g.reason] : [],
    passed: g.passed,
  }));
  const signalChecks: CheckResult[] = signals.map((s) => ({
    dimension: s.id,
    score: Math.round((100 * s.points) / s.max),
    details: s.detail,
    issues: [],
    passed: s.points >= s.max * 0.6,
  }));
  return [...gateChecks, ...signalChecks];
}

function buildSummary(input: {
  score: number;
  band: ScoreBand;
  gates: GateReport[];
  signals: SignalReport[];
  requirements: string;
  executed: number;
  assertions: number;
}): string {
  const { score, band, gates, signals, requirements, executed, assertions } = input;
  const failed = gates.filter((g) => !g.passed);
  const head = `Score: ${score}/100 (${band}). ${executed} tests executed, ${assertions} real assertions.`;
  const gateLine =
    failed.length === 0
      ? `All ${gates.length} gates passed.`
      : `${failed.length}/${gates.length} gates failed: ${failed.map((g) => `${g.id} (${g.reason ?? "failed"})`).join("; ")}.`;
  const signalLine =
    band === "pass"
      ? `Ranked ${signals.reduce((s, x) => s + x.points, 0).toFixed(1)}/20 on quality signals.`
      : "";
  return [head, gateLine, signalLine, `Requirements: ${requirements}.`].filter(Boolean).join(" ");
}

function buildRecommendations(gates: GateReport[], signals: SignalReport[], issues: string[]): string[] {
  const recs: string[] = [];
  for (const gate of gates) {
    if (!gate.passed) recs.push(`Fix the ${gate.id} gate: ${gate.reason ?? "failed"}`);
  }
  for (const issue of issues.slice(0, 2)) recs.push(issue);
  for (const signal of signals) {
    if (signal.points < signal.max * 0.5) {
      recs.push(`Improve ${signal.id}: ${signal.detail}`);
    }
  }
  return recs.slice(0, 6);
}

// ─── Ecosystem detection ─────────────────────────────────────

interface Command {
  cmd: string;
  args: string[];
  cwd: string;
}

type TestFamily = "node-tap" | "vitest" | "mocha" | "pytest" | "unittest" | "go" | "cargo" | "maven" | "gradle";

interface Plan {
  ecosystem: "node" | "python" | "go" | "rust" | "java" | "make" | "none";
  family: TestFamily;
  install: Command[];
  build: Command | null;
  test: Command | null;
}

/**
 * Find the build and test commands the repository itself declares.
 *
 * "Declared" is the point: a test command that exists but is never invoked is not
 * evidence, so the gate runs the command the project says is its suite.
 */
function detectPlan(dir: string, files: string[], allowInstall: boolean): Plan {
  const has = (name: string) => files.includes(name);
  const go = whichBinary("go");

  if (has("go.mod")) {
    return {
      ecosystem: "go",
      family: "go",
      install: allowInstall ? [{ cmd: go, args: ["mod", "download"], cwd: dir }] : [],
      build: { cmd: go, args: ["build", "./..."], cwd: dir },
      test: { cmd: go, args: ["test", "./...", "-count=1", "-v"], cwd: dir },
    };
  }

  if (has("Cargo.toml")) {
    return {
      ecosystem: "rust",
      family: "cargo",
      install: [],
      build: { cmd: "cargo", args: ["build", "--offline"], cwd: dir },
      test: { cmd: "cargo", args: ["test", "--offline"], cwd: dir },
    };
  }

  if (has("pom.xml")) {
    return {
      ecosystem: "java",
      family: "maven",
      install: [],
      build: { cmd: "mvn", args: ["-q", "-o", "-DskipTests", "compile"], cwd: dir },
      test: { cmd: "mvn", args: ["-q", "-o", "test"], cwd: dir },
    };
  }

  if (has("build.gradle") || has("build.gradle.kts")) {
    return {
      ecosystem: "java",
      family: "gradle",
      install: [],
      build: { cmd: "gradle", args: ["--offline", "-q", "compileJava"], cwd: dir },
      test: { cmd: "gradle", args: ["--offline", "-q", "test"], cwd: dir },
    };
  }

  if (has("package.json")) {
    return nodePlan(dir, files, allowInstall);
  }

  if (has("pyproject.toml") || has("setup.py") || has("setup.cfg") || files.some((f) => f.endsWith(".py"))) {
    return pythonPlan(dir, allowInstall);
  }

  if (has("Makefile")) {
    const makefile = readText(join(dir, "Makefile")) ?? "";
    if (/^test:/m.test(makefile)) {
      return {
        ecosystem: "make",
        family: "node-tap",
        install: [],
        build: /^build:/m.test(makefile) ? { cmd: "make", args: ["build"], cwd: dir } : null,
        test: { cmd: "make", args: ["test"], cwd: dir },
      };
    }
  }

  return { ecosystem: "none", family: "node-tap", install: [], build: null, test: null };
}

function nodePlan(dir: string, files: string[], allowInstall: boolean): Plan {
  const root = readPackageJson(dir);
  const hasDeps =
    !!root &&
    (Object.keys(root.dependencies ?? {}).length > 0 ||
      Object.keys(root.devDependencies ?? {}).length > 0);

  const lockfile = ["package-lock.json", "npm-shrinkwrap.json"].find((f) => existsSync(join(dir, f)));
  const install: Command[] =
    allowInstall && hasDeps
      ? [
          lockfile
            ? { cmd: "npm", args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: dir }
            : { cmd: "npm", args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: dir },
        ]
      : [];

  const buildScript = typeof root?.scripts?.build === "string" && root.scripts.build.trim() !== "";
  const testScript = typeof root?.scripts?.test === "string" && root.scripts.test.trim() !== "";

  if (!testScript) {
    // No declared suite at the root: a workspace package's own suite is still the
    // project's suite, so look one level down before giving up.
    const nested = files
      .filter((f) => f.endsWith("/package.json") && f.split("/").length === 2)
      .sort()
      .find((f) => {
        const pkg = readPackageJson(join(dir, dirname(f)));
        return typeof pkg?.scripts?.test === "string" && pkg.scripts.test.trim() !== "";
      });
    if (nested) {
      const sub = join(dir, dirname(nested));
      const subPkg = readPackageJson(sub);
      const subBuild =
        typeof subPkg?.scripts?.build === "string" && subPkg.scripts.build.trim() !== "";
      return {
        ecosystem: "node",
        family: nodeFamily(subPkg?.scripts?.test ?? ""),
        install,
        build: subBuild
          ? { cmd: "npm", args: ["run", "build", "--prefix", sub], cwd: dir }
          : null,
        test: { cmd: "npm", args: ["test", "--prefix", sub], cwd: dir },
      };
    }
  }

  // No build script is not the same as nothing to compile: for plain JavaScript
  // the ecosystem's compile step is a parse check, and a tree whose sources do not
  // parse is a tree that cannot run. TypeScript without a build script still has
  // no compile step to prove, and says so in the gate's reason.
  const jsSources = files
    .filter((f) => /\.(js|mjs|cjs)$/.test(f) && !isTestFile(f))
    .sort()
    .slice(0, 200);

  return {
    ecosystem: "node",
    family: nodeFamily(root?.scripts?.test ?? ""),
    install,
    build: buildScript
      ? { cmd: "npm", args: ["run", "build"], cwd: dir }
      : jsSources.length > 0
        ? {
            cmd: "sh",
            args: [
              "-c",
              'for f in "$@"; do node --check "$f" || { echo "syntax error: $f"; exit 1; }; done',
              "sh",
              ...jsSources,
            ],
            cwd: dir,
          }
        : null,
    test: testScript ? { cmd: "npm", args: ["test"], cwd: dir } : null,
  };
}

/** Which runner the declared test script drives, so its output can be read. */
function nodeFamily(script: string): TestFamily {
  if (/node\s+--test|--test\b/.test(script)) return "node-tap";
  if (/mocha/.test(script)) return "mocha";
  return "vitest";
}


/**
 * The test dependencies a Python project declares for itself.
 *
 * A suite that cannot import `freezegun` proves nothing about the code, and the
 * project already says which packages it needs: `[dependency-groups]` (PEP 735)
 * or `[project.optional-dependencies]`, under a test-ish key. Names only; pip
 * resolves the rest.
 */
function pythonTestDeps(dir: string): string[] {
  const toml = readText(join(dir, "pyproject.toml")) ?? "";
  const found = new Set<string>();
  let section = "";
  let collecting = false;
  let collectingKey = "";

  const take = (line: string) => {
    for (const match of line.matchAll(/["']([^"']+)["']/g)) {
      const name = match[1].trim().split(/[\s<>=!;[\]]/)[0];
      if (name) found.add(name);
    }
  };

  for (const raw of toml.split("\n")) {
    const line = raw.trim();
    if (collecting) {
      take(line);
      if (line.includes("]")) collecting = false;
      continue;
    }
    const sec = line.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1];
      continue;
    }
    if (section !== "dependency-groups" && section !== "project.optional-dependencies") continue;
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*\[(.*)$/);
    if (!kv) continue;
    if (!/^(tests?|testing|dev)$/i.test(kv[1])) continue;
    collectingKey = kv[1];
    void collectingKey;
    take(kv[2]);
    if (!kv[2].includes("]")) collecting = true;
  }
  return [...found];
}

function pythonPlan(dir: string, allowInstall: boolean): Plan {
  // A private virtualenv inside the tree holds only third-party tooling (pytest).
  // The deliverable's own package is never installed, so no build backend of
  // theirs runs outside the sandbox.
  const venv = join(dir, ".covenant", "venv");
  const python = join(venv, "bin", "python");
  // pytest, plus whatever the project declares as its own test dependencies.
  // Nothing of the deliverable's is installed: its build backend would run
  // outside the sandbox, so the tree is imported from src/ instead.
  const deps = ["pytest", ...pythonTestDeps(dir)];
  const install: Command[] = allowInstall
    ? [
        { cmd: "python3", args: ["-m", "venv", venv], cwd: dir },
        { cmd: join(venv, "bin", "pip"), args: ["install", "-q", ...new Set(deps)], cwd: dir },
      ]
    : [];

  return {
    ecosystem: "python",
    family: "pytest",
    install,
    build: {
      cmd: python,
      args: ["-m", "compileall", "-q", "-x", "(^|/)(\\.covenant|node_modules|\\.git)/", "."],
      cwd: dir,
    },
    test: {
      cmd: python,
      args: ["-c", PYTEST_BOOTSTRAP],
      cwd: dir,
    },
  };
}

/**
 * Run pytest with the repository importable, without installing the package.
 * `src` first, then the tree root, which covers both layouts in use.
 */
const PYTEST_BOOTSTRAP =
  "import os,sys\n" +
  "sys.path[:0]=[p for p in ('src','.') if os.path.isdir(p)]\n" +
  "import pytest\n" +
  "raise SystemExit(pytest.main(['-q','--no-header','-p','no:cacheprovider']))";

interface PackageJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

function readPackageJson(dir: string): PackageJson | null {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
  } catch {
    return null;
  }
}

// ─── Process runners ─────────────────────────────────────────

const SANDBOX_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * The sandbox's PATH is fixed, and a language toolchain does not always live on
 * it (Go installs under /usr/local/go/bin). Resolve the binary here and pass an
 * absolute path, so the same command works inside and outside the namespace.
 */
function whichBinary(name: string): string {
  const extra = ["/usr/local/go/bin", "/usr/lib/go/bin", join(process.env.HOME ?? "/root", "go/bin")];
  for (const dir of [...SANDBOX_PATH.split(":"), ...extra]) {
    const candidate = join(dir, name);
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* keep looking */ }
  }
  return name;
}

/**
 * Everything the deliverable's code touches runs through lib/sandbox.ts: an empty
 * environment (no key), no network, a hard wall-clock timeout, and only the cloned
 * tree writable.
 */
function runInSandbox(command: Command, timeoutMs: number) {
  return runIsolated(command.cmd, command.args, { cwd: command.cwd, timeoutMs });
}

interface RunResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Fetching inputs (dependencies) needs the network, so it cannot run inside the
 * namespace. It runs with an environment built from scratch — no PRIVATE_KEY, no
 * inherited secrets — and with script execution disabled, so no deliverable code
 * runs here. Everything that executes the deliverable goes through the sandbox.
 */
function runWithNetwork(command: Command, timeoutMs: number): RunResult {
  const home = mkdtempSync(join(tmpdir(), "covenant-install-home-"));
  try {
    const env = networkEnv(home);
    const run = spawnSync(command.cmd, command.args, {
      cwd: command.cwd,
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      env,
      stdio: "pipe",
      maxBuffer: 16 * 1024 * 1024,
    });
    const timedOut = !!(run.error && (run.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
    return {
      ok: run.status === 0 && !timedOut,
      exitCode: run.status,
      timedOut,
      stdout: run.stdout ? run.stdout.toString() : "",
      stderr: run.stderr ? run.stderr.toString() : "",
    };
  } finally {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch { /* best effort */ }
  }
}

function networkEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: SANDBOX_PATH,
    HOME: home,
    CI: "true",
    NODE_ENV: "development",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "echo",
    GIT_CONFIG_NOSYSTEM: "1",
    npm_config_cache: join(CACHE_ROOT, "npm"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    npm_config_yes: "true",
    PIP_CACHE_DIR: join(CACHE_ROOT, "pip"),
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    GOFLAGS: "-mod=mod",
    GOPATH: join(CACHE_ROOT, "go"),
    GOCACHE: join(CACHE_ROOT, "go-build"),
  };
}

function firstFailure(output: string): string {
  const clean = stripAnsi(output);
  const line = clean
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /error|failed|cannot|not found|revert/i.test(l) && l.length > 8);
  return line ? line.slice(0, 200) : "";
}

// ─── Test output parsing ─────────────────────────────────────

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-9;]*m/g, "");
}

/**
 * Count tests that actually executed, and how many failed.
 *
 * "Executed" is the number the runner reports for tests it ran, not the number of
 * files on disk: four empty test files execute zero tests, and a suite that
 * cannot import its own code executes zero too.
 */
function tallyTests(output: string, family: TestFamily): { executed: number; failed: number } {
  const text = stripAnsi(output);
  let executed = 0;
  let failed = 0;

  const sumAll = (re: RegExp, execGroup: number, failGroup: number) => {
    let m: RegExpExecArray | null;
    const r = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    while ((m = r.exec(text)) !== null) {
      executed += parseInt(m[execGroup] ?? "0", 10) || 0;
      if (failGroup > 0) failed += parseInt(m[failGroup] ?? "0", 10) || 0;
      if (m.index === r.lastIndex) r.lastIndex++;
    }
  };

  if (family === "node-tap") {
    sumAll(/# pass (\d+)/, 1, 0);
    sumAll(/# fail (\d+)/, 0, 1);
  } else if (family === "vitest") {
    // vitest: "Tests  63 passed (63)" / "Tests  1 failed | 7 passed (8)"
    // jest:   "Tests:       1 failed, 7 passed, 8 total"
    sumAll(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed/, 2, 1);
    sumAll(/Tests:\s+(?:(\d+) failed,\s*)?(\d+) passed/, 2, 1);
  } else if (family === "mocha") {
    sumAll(/(\d+) passing/, 1, 0);
    sumAll(/(\d+) failing/, 0, 1);
  } else if (family === "pytest") {
    sumAll(/(\d+) passed/, 1, 0);
    sumAll(/(\d+) failed/, 0, 1);
    sumAll(/(\d+) error/, 0, 1);
  } else if (family === "unittest") {
    sumAll(/Ran (\d+) tests?/, 1, 0);
    sumAll(/(\d+) failures?/, 0, 1);
  } else if (family === "go") {
    sumAll(/--- PASS: /, 0, 0);
    // count passes and failures explicitly
    executed = (text.match(/--- PASS: /g) || []).length;
    failed = (text.match(/--- FAIL: /g) || []).length;
    if (executed === 0 && failed === 0) {
      // non-verbose fallback: one ok line per package
      executed = (text.match(/^ok\s+\S+/gm) || []).length;
      failed = (text.match(/^FAIL\s+\S+/gm) || []).length;
    }
  } else if (family === "cargo") {
    sumAll(/test result: \w+\. (\d+) passed; (\d+) failed/, 1, 2);
  } else if (family === "maven") {
    sumAll(/Tests run: (\d+), Failures: (\d+)/, 1, 2);
  } else if (family === "gradle") {
    sumAll(/(\d+) tests? completed/, 1, 0);
  }

  if (family !== "go") {
    // A failed run can print several blocks; keep the counts we summed.
  }
  return { executed, failed };
}

// ─── Static analysis ─────────────────────────────────────────

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "coverage",
  "__pycache__",
  "target",
  "vendor",
  ".venv",
  "venv",
  ".covenant",
  "artifacts",
  "cache",
  "typechain-types",
  ".cache",
  ".turbo",
  ".mimocode",
  ".claude-flow",
]);

const SOURCE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".sol", ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php", ".c", ".h", ".cpp",
]);

const TEST_DIR_NAMES = new Set([
  "test",
  "tests",
  "__tests__",
  "spec",
  "e2e",
  "integration",
  "__integration__",
  "__e2e__",
]);

/** Every tracked file, relative to the tree root, sorted so walks are deterministic. */
function walk(dir: string, prefix = "", depth = 0): string[] {
  if (depth > 12) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    if (entry.startsWith(".") && entry !== "__tests__") continue;
    const relPath = prefix ? `${prefix}/${entry}` : entry;
    const full = join(dir, entry);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      out.push(...walk(full, relPath, depth + 1));
    } else {
      out.push(relPath);
    }
  }
  return out;
}

function isSourceFile(relPath: string): boolean {
  return SOURCE_EXTS.has(extname(relPath).toLowerCase());
}

function isTestFile(relPath: string): boolean {
  const name = relPath.split("/").pop() ?? "";
  if (/\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)) return true;
  if (/^test_.*\.py$/.test(name) || /_test\.py$/.test(name)) return true;
  if (/^test.*\.py$/i.test(name) && relPath.split("/").length > 1) return true;
  if (/_test\.go$/.test(name)) return true;
  if (/(^Test.*|.*Tests?)\.(java|kt|cs|scala)$/.test(name)) return true;
  if (/\.t\.sol$/.test(name)) return true;
  // Anything inside a test directory is test code, whatever it is named.
  const parts = relPath.split("/");
  parts.pop();
  return parts.some((p) => TEST_DIR_NAMES.has(p)) && isSourceFile(relPath);
}

function readText(path: string): string | null {
  try {
    const stat = statSync(path);
    if (stat.size > 2 * 1024 * 1024) return null;
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

function rel(root: string, path: string): string {
  return path.startsWith(root) ? path.slice(root.length + 1) : path;
}

function countLogicLines(dir: string, files: string[]): number {
  let total = 0;
  for (const file of files) {
    const content = readText(join(dir, file));
    if (content === null) continue;
    total += codeLineCount(content);
  }
  return total;
}

function codeLineCount(content: string): number {
  let count = 0;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (
      line.startsWith("//") ||
      line.startsWith("#") ||
      line.startsWith("/*") ||
      line.startsWith("*") ||
      line.startsWith("--") ||
      line.startsWith("<!--")
    ) {
      continue;
    }
    count++;
  }
  return count;
}

const ASSERTION_LINE = [
  /\bexpect\s*\(/,
  /\bassert\s*\(/,
  /\bassert\.[A-Za-z_]/,
  /^\s*assert\s+[^=]/,
  /\bself\.assert[A-Za-z_]*\s*\(/,
  /\bassert(Equal|Equals|True|False|Null|NotNull|In|NotIn|Raises|Greater|Less|AlmostEqual)\s*\(/,
  /\bt\.(Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/,
  /\bassert(_eq|_ne)?!\s*[\(\[]/,
  /\b(EXPECT|ASSERT)_[A-Z_]+\s*\(/,
];

/**
 * Assertion calls that assert nothing. A suite of `assert true` executes, passes,
 * and proves nothing, so those lines are counted separately and never reach the
 * floor.
 */
const TRIVIAL_ASSERTION = [
  /^\s*assert\s*\(\s*(true|1)\s*\)\s*;?\s*$/,
  /^\s*assert\s+(True|1)\s*$/,
  /expect\s*\(\s*(true|1|'[^']*'|"[^"]*"|\d+)\s*\)\s*\.\s*to(Be|Equal|StrictEqual|BeTruthy|BeFalsy|BeDefined)\s*\(\s*(true|1|'[^']*'|"[^"]*"|\d+)\s*\)/,
  /assert\s*\.\s*(ok|isTrue|strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(true|1|'[^']*'|"[^"]*"|\d+)\s*(,\s*(true|1|'[^']*'|"[^"]*"|\d+)\s*)?\)/,
  /self\s*\.\s*assert(True|Equal|Is)\s*\(\s*(True|1)\s*(,\s*(True|1)\s*)?\)/,
  /assert(Equal|Equals|True)\s*\(\s*(true|1)\s*,\s*(true|1)\s*\)/,
  /t\s*\.\s*(Error|Fatal)f?\s*\(\s*"(true|1)"\s*\)/,
];

function countAssertions(content: string): { real: number; trivial: number } {
  let real = 0;
  let trivial = 0;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("//") || line.startsWith("#!")) continue;
    if (!ASSERTION_LINE.some((re) => re.test(line))) continue;
    if (TRIVIAL_ASSERTION.some((re) => re.test(line))) {
      trivial++;
    } else {
      real++;
    }
  }
  return { real, trivial };
}

function countTestCases(content: string): number {
  const patterns = [
    /\bit\s*\(\s*['"`]/g,
    /\btest\s*\(\s*['"`]/g,
    /^\s*def test_\w+/gm,
    /^func Test\w+/gm,
    /#\[test\]/g,
    /@Test\b/g,
    /^\s*it ['"]/gm,
    /\bdescribe\s*\(\s*['"`]/g,
  ];
  let total = 0;
  for (const re of patterns) {
    const matches = content.match(re);
    if (matches) total += matches.length;
  }
  // `describe` blocks are containers, not cases.
  return Math.max(total - (content.match(/\bdescribe\s*\(\s*['"`]/g) || []).length, 0);
}

/**
 * Does this test file reach the repository's own code?
 *
 * A relative import that resolves to an existing file counts, as does a Python
 * import whose root is a module in the tree. Go, Rust and Java keep their tests
 * in the package, so a test file sitting next to non-test sources counts.
 */
function isCoupled(dir: string, file: string, content: string): boolean {
  const full = join(dir, file);
  const ext = extname(file).toLowerCase();

  if (ext === ".go" || ext === ".rs") {
    const folder = dirname(full);
    const siblings = safeReaddir(folder);
    return siblings.some(
      (s) => isSourceFile(s) && !isTestFile(s) && s !== (file.split("/").pop() ?? "")
    );
  }

  if (ext === ".py") {
    const re = /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const root = (m[1] ?? m[2] ?? "").split(".")[0];
      if (!root) continue;
      if (
        existsSync(join(dir, root)) ||
        existsSync(join(dir, root, "__init__.py")) ||
        existsSync(join(dir, "src", root)) ||
        existsSync(join(dir, "lib", root))
      ) {
        return true;
      }
    }
    return false;
  }

  const re = /(?:from\s+|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    const spec = m[1];
    if (!spec.startsWith(".")) continue;
    const base = resolve(dirname(full), spec);
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.mjs`,
      `${base}.cjs`,
      `${base}.json`,
      join(base, "index.ts"),
      join(base, "index.js"),
      // TypeScript ESM writes `./x.js` for a `x.ts` file.
      base.replace(/\.js$/, ".ts"),
      base.replace(/\.js$/, ".tsx"),
      base.replace(/\.mjs$/, ".mts"),
    ];
    if (candidates.some((c) => existsSync(c))) return true;
  }
  return false;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

// ─── Signals ─────────────────────────────────────────────────

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Logarithmic: the 1st test is worth more than the 100th, and it saturates. */
function logRatio(value: number, cap: number): number {
  if (value <= 1) return 0;
  return Math.min(1, Math.log10(value) / Math.log10(cap));
}

function structureSignal(dir: string, files: string[], testFiles: string[], sourceFiles: string[]): SignalReport {
  const topDirs = new Set<string>();
  for (const f of sourceFiles) {
    const parts = f.split("/");
    if (parts.length > 1) topDirs.add(parts[0]);
  }
  const codeDirs = new Set(
    [...topDirs].filter((d) => !TEST_DIR_NAMES.has(d) && !/^\./.test(d))
  );
  const testDirs = new Set(
    testFiles.map((f) => {
      const parts = f.split("/");
      parts.pop();
      return parts.join("/") || ".";
    })
  );
  let points = 0;
  if (codeDirs.size >= 2 || ["src", "lib", "app"].some((d) => existsSync(join(dir, d)))) points += 1;
  if (testDirs.size >= 2 || sourceFiles.length >= 8) points += 1;
  if (sourceFiles.length >= 8) points += 1;
  return {
    id: "structure",
    points,
    max: 3,
    detail: `${codeDirs.size} source dirs, ${testDirs.size} test dirs, ${sourceFiles.length} source files, ${files.length} files`,
  };
}

function documentationSignal(dir: string): SignalReport {
  const readme = ["README.md", "readme.md", "README.rst", "README"].find((f) => existsSync(join(dir, f)));
  const content = readme ? readText(join(dir, readme)) ?? "" : "";
  let points = 0;
  if (content.length >= 500 && /^#/m.test(content)) points += 1;
  if (/```/.test(content) || existsSync(join(dir, "docs"))) points += 1;
  return {
    id: "documentation",
    points,
    max: 2,
    detail: readme ? `${readme}, ${content.length} chars` : "no README",
  };
}

function securitySignal(dir: string, files: string[]): SignalReport {
  const sources = files.filter(
    (f) => isSourceFile(f) && !/\.(md|example|sample|test|spec)\./i.test(f) && !isTestFile(f)
  );
  const secretRe = /(API_KEY|SECRET|PRIVATE_KEY|PASSWORD|ACCESS_TOKEN)\s*[:=]\s*['"][^'"]{6,}['"]/;
  const riskyRe = /\beval\s*\(|\binnerHTML\b|query\s*\(\s*['"`][^'"`]*\$\{/;
  let secrets = 0;
  let risky = 0;
  for (const file of sources) {
    const content = readText(join(dir, file));
    if (content === null) continue;
    if (secretRe.test(content)) secrets++;
    if (riskyRe.test(content)) risky++;
  }
  let points = 3;
  if (secrets > 0) points -= 2;
  if (risky > 0) points -= 1;
  return {
    id: "security",
    points: Math.max(0, points),
    max: 3,
    detail: `${secrets} files with credential-shaped assignments, ${risky} files with eval/innerHTML/query interpolation`,
  };
}

function hygieneSignal(dir: string): SignalReport {
  const lock =
    ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Pipfile.lock", "poetry.lock", "go.sum", "Cargo.lock", "requirements.txt"]
      .some((f) => existsSync(join(dir, f)));
  const lint = [
    ".eslintrc", ".eslintrc.js", ".eslintrc.json", "eslint.config.js", "eslint.config.mjs",
    ".pylintrc", "ruff.toml", ".ruff.toml", "setup.cfg", ".golangci.yml", "rustfmt.toml",
  ].some((f) => existsSync(join(dir, f)));
  const ignore = existsSync(join(dir, ".gitignore"));
  let points = 0;
  if (lock) points += 1;
  if (lint || ignore) points += 1;
  return {
    id: "hygiene",
    points,
    max: 2,
    detail: `lockfile ${lock}, lint config ${lint}, gitignore ${ignore}`,
  };
}

// ─── Canonical JSON ──────────────────────────────────────────

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

// ─── Review Queue ──────────────────────────────────────────────

interface ReviewEntry {
  taskId: string;
  worker: string;
  repoUrl: string;
  score: number;
  verdict: string;
  checks: CheckResult[];
  timestamp: number;
  reviewStatus: "pending" | "approved" | "rejected";
}

function addToReviewQueue(result: VerificationResult, taskId: string, worker: string): void {
  const queue = loadStore<ReviewEntry[]>("review_queue", []);
  queue.push({
    taskId,
    worker,
    repoUrl: result.repoUrl,
    score: result.score,
    verdict: result.verdict,
    checks: result.checks,
    timestamp: result.timestamp,
    reviewStatus: "pending",
  });
  saveStore("review_queue", queue);
}

export function getReviewQueue(): ReviewEntry[] {
  return loadStore<ReviewEntry[]>("review_queue", []).filter(r => r.reviewStatus === "pending");
}

export function resolveReview(taskId: string, approved: boolean): boolean {
  const queue = loadStore<ReviewEntry[]>("review_queue", []);
  const entry = queue.find(r => r.taskId === taskId && r.reviewStatus === "pending");
  if (!entry) return false;
  entry.reviewStatus = approved ? "approved" : "rejected";
  saveStore("review_queue", queue);
  return true;
}
