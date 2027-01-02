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
 *      assertions, the repository must contain real logic, the tests must touch
 *      the repository's own code, and the tree must carry no live credential.
 *      Failing any gate drops the repository into the fail band. Gates are
 *      never averaged away: no amount of documentation or clean structure buys
 *      a missing test suite, and no amount of it covers a leaked key.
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
import { spawn, spawnSync } from "child_process";
import { runCommand, runForOutput } from "./exec.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  lstatSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { createHash } from "crypto";
import { dirname, extname, join, posix, resolve, sep,
  isAbsolute,
} from "path";
import { fileURLToPath } from "url";
import { isCommentLine, loadSecretShapes, matchPrefixRules, matchStructuralRules, skippedPath } from "./secret-shapes.js";
import { randomBytes } from "crypto";
import { parseEvidence } from "./evidence.js";
import { DECLARATION_PATH, judgeDeclaredEvidence, parseDeclaration, type EvidenceDeclaration } from "./evidence-hatch.js";
import { loadStore, saveStore } from "./store.js";
import { VERDICT_THRESHOLD, classifyScore } from "./verdict.js";
import { beginSandboxRun, runIsolated, runIsolatedAsync, runIsolatedWithNetwork, sandboxAvailable } from "./sandbox.js";
import { reviewBrief, type BriefReview } from "./brief-criteria.js";
import { bindBrief, type BriefCommitment } from "./brief-binding.js";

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
    // A document has no tree to hash and no commands to run; the CID is its hash.
    deliverableHash: cid,
    commands: [],
    secretFindings: [],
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
  /** False when the check's clause could not be evaluated, so `passed: false` is not a failure. */
  evaluated?: boolean;
}

/** 0-39 fail, 40-69 undetermined, 80-100 pass. See the file header. */
export type ScoreBand = "fail" | "inconclusive" | "pass";

export interface GateReport {
  id: string;
  passed: boolean;
  /**
   * False when a clause this gate is made of could not be evaluated at all, as
   * opposed to being evaluated and failed. A gate that cannot read the language
   * it was asked about is not evidence that the deliverable is bad, and it is not
   * evidence that it is good either: the run says which clause went unmeasured
   * and refuses to call the result a pass. Omitted when every clause was read.
   */
  evaluated?: boolean;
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

/**
 * The error that stopped a suite from collecting, or null.
 *
 * A collection error and a suite that ran and executed nothing both arrive as zero
 * executed tests, and they mean opposite things: one is the tree's test files being
 * unable to import, the other is a suite that genuinely has nothing to run. Counting
 * the first as the second is how pallets/click read as a tree with no tests while its
 * real problem was that its own package metadata was not installed.
 *
 * **The predicate is the runner's own exit status, not its prose.** A tree can print
 * "error during collection" - that is text, and text is something the tree controls,
 * which is the same escape as a classifier keyed on a `bwrap:` prefix or a not-found
 * line. pytest publishes the taxonomy this needs:
 *
 *   exit 0  the suite ran and passed (an all-skipped suite is this: 0 executed, exit 0)
 *   exit 1  the suite ran and something failed
 *   exit 2  the run was interrupted before it could collect - a collection error
 *   exit 5  no tests were collected at all
 *
 * so for python the exit status alone separates the three causes. jest, vitest and
 * cargo have no equivalent taxonomy - cargo returns 101 for a failing suite and for a
 * test binary that would not compile - so for those the exit status is a required
 * co-condition (non-zero) and the text match is the fallback, named as such here so a
 * reader knows which runners it applies to and why. The matched line is used for the
 * detail either way: it is evidence in the row, not the decision.
 *
 * Keyed on the plan's family, and total over them. The previous version was keyed partly
 * on reporter kinds - `vitest-json`, `jest-json`, `mocha-json`, `npm` - which are not plan
 * families at all, so those arms could never fire. Every family the plan can return now has
 * an arm saying what a collection failure looks like in it, or that there is no such thing
 * in that family.
 *
 * Which arms can actually fire was measured, family by family, on a tree that fails to load
 * and on a tree with no test file at all (the cases are in
 * verifier/calibration/adversarial/run.mjs):
 *
 *   pytest  fires: exit 2 plus the collection banner, and the banner reaches stdout.
 *   cargo   fires: the compile error reaches stdout, and the case
 *           `cargo-test-binary-does-not-compile` proves it - a crate whose library builds
 *           and whose `tests/` file does not, so the build gate passes and the test gate
 *           names the collection failure. The summary line cargo prints means this arm
 *           fires on its first pattern in both engines; the second pattern is kept because
 *           it is what an output without that summary looks like, not because a row reaches
 *           it.
 *   vitest  cannot fire, and there is nothing to build on: the two trees are identical in
 *           every observable the verifier reads - exit 1, both streams empty, zero case
 *           events, and a run-end event reporting zeros. The row keeps reading
 *           suite_executed_nothing.
 *   jest    cannot fire, but a named signal exists to start from: the empty tree prints
 *           "No tests found, exiting with code 1" and the load failure prints nothing. So
 *           the only discriminator today is the absence of a message, which is the shape
 *           this file has spent the week removing. Its row keeps reading
 *           suite_executed_nothing too, and for a different reason than vitest's: there is
 *           something to build on here, and what is missing is a positive signal.
 *   mocha   cannot fire either, and not for want of text: mocha prints the load error on
 *           stderr, but it emits no events on the pipe at all for either tree - not one case
 *           event, not a run-end event - so the zero-evidence guard answers first and the
 *           row reads "the runner emitted no test events on the verifier's pipe". Adding
 *           `ERR_MODULE_NOT_FOUND` and `Cannot find package` to this arm was tried and
 *           changed nothing, which is how that was found.
 *
 *           The pattern is not the blocker here and widening it again would be a change
 *           with no reading behind it: the zero-evidence guard answers before the arm is
 *           reached, so no pattern in this list can make mocha fire. What would is a
 *           positive signal on the pipe for a run that loaded nothing, and that is a
 *           different change.
 *   node    is not a collection failure at all: node reports a file that cannot load as one
 *           failing test (`# tests 1`, `# fail 1`) and prints no module text, so the row
 *           reads "1 executed tests failed". Terse, and not wrong.
 *
 * The run-end event cannot separate a failed collection from an empty suite either: vitest
 * and jest both emit it with zeros on a load failure. That is why vitest and jest stay on
 * the zero naming rather than on a guess.
 */
function collectionFailure(exitCode: number | null, output: string, family: string): string | null {
  const quote = (patterns: RegExp[]): string | null => {
    for (const line of output.split("\n")) {
      for (const pattern of patterns) {
        if (pattern.test(line)) return line.trim().slice(0, 300);
      }
    }
    return null;
  };
  switch (family) {
    case "pytest":
      if (exitCode !== 2) return null;
      return quote([/error during collection/i, /ERROR collecting /i, /Interrupted: \d+ error/i]) ??
        "pytest exited 2, which is an interrupted run: it did not collect the suite";
    case "node-tap":
    case "vitest":
    case "jest":
    case "mocha":
      if (exitCode === 0 || exitCode === null) return null;
      return quote([/Test suite failed to run/i, /Cannot find module/i, /failed to collect/i]);
    case "cargo":
      // One pattern, and the test target is part of it: `could not compile ... (test "...")`
      // is cargo's summary for a test binary that did not build. The second pattern this
      // arm used to carry - `error[E...]` on a line naming `tests/` - could not fire, because
      // cargo's human output puts the error on one line and the `--> tests/...` span on the
      // next, and the verifier does not ask for `--message-format=short`. A pattern that
      // cannot fire claims a capability nobody has seen work, so it is gone from both
      // engines, and both now require the test target for the same reason: a library that
      // does not compile is the build gate's finding, not a suite that could not be collected.
      if (exitCode === 0 || exitCode === null) return null;
      return quote([/could not compile .*\(test/i]);
    case "go":
      // A go test binary that does not build is the build gate's finding, not a collection
      // failure: `go test` reports the package that did not compile, and the build gate
      // already names it. Naming it twice would give one defect two names on one row.
      return null;
    default:
      // maven, gradle, unittest, and anything added later. Stated rather than omitted: this
      // map is meant to be total over the families the plan can return, and a family that
      // falls here is a gap a reader can see instead of an arm that silently never fires.
      return null;
  }
}

/** One command the run actually executed, with what it printed. */
export interface CommandEvidence {
  step: "install" | "build" | "test";
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  /** The tail of the command's combined output, quoted as it was printed. */
  output: string;
}

/** A credential found in the tree, by file and line. The value is never repeated. */
export interface SecretFinding {
  file: string;
  line: number;
  rule: string;
  excerpt: string;
  /**
   * "high" fails the gate; "info" is reported and does not. A published Hardhat
   * default key is the only thing that lands in "info": it is public by
   * construction, and a worker should still be told not to ship a hardcoded local
   * key even where it is harmless.
   */
  severity?: "high" | "info";
  note?: string;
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
  /** SHA-256 over the tree: every path and the SHA-256 of its bytes, in order. */
  deliverableHash: string;
  /** Every command the run executed, with its exit code and the output it printed. */
  commands: CommandEvidence[];
  /** Live credentials found in the tree, with the file and line that carry them. */
  secretFindings: SecretFinding[];
  /**
   * The one acceptance criterion this run checked, from the brief's text: the
   * capability it names, whether the tree defines it, whether a test calls it,
   * and a finding when either side is missing. It never moves the score.
   */
  briefReview?: BriefReview;
  /** Set when the verifier could not decide, so the band is "inconclusive". */
  inconclusiveReason?: string;
  /**
   * The reason code a refusal is filed under, mirroring the Rust binary's
   * `refusals[].code`. Set only on a refusal (an inconclusive result with no
   * gates), so a client can tell "the verifier would not judge this" from "the
   * deliverable failed".
   */
  refusalCode?: string;
  /**
   * Everything this run declined to judge, by the code a caller routes on.
   *
   * The same shape the Rust binary emits on every run. A refusal that empties the
   * report (an unsupported ecosystem, a missing toolchain) is also carried in
   * `refusalCode`, because there is nothing else to read. A clause that could not
   * be measured inside a run that still judged everything else is listed here and
   * leaves its gate marked `evaluated: false`, so the run is honest about the gap
   * without throwing away the gates it did read.
   */
  refusals?: { code: string; detail: string }[];
  /**
   * What the run could not do, or did under a limitation, without declining to judge.
   *
   * The Rust binary's `notices`, and the same distinction: a refusal says the
   * verifier would not score this tree, a notice says it scored it on a host that
   * could not do something - it ran the host's toolchain, or it had no install
   * namespace. The two were one list, which made every honest row look refused and
   * left no way to say that a particular row was. Empty or absent when the run had
   * no limitation to report.
   */
  notices?: { code: string; detail: string }[];
  timestamp: number;
}

export interface ScoreOptions {
  repoUrl?: string;
  requirements?: string;
  commit?: string;
  depth?: "quick" | "standard" | "deep";
  /** Install dependencies before building. Off for fixtures that ship none. */
  install?: boolean;
  /**
   * The paths the COMMIT contains, relative to the tree being scored.
   *
   * The tree gate has to answer "what did the commit ship", and a directory
   * cannot answer that once anything has been built in it: a dist the verifier
   * just produced looks exactly like a committed one. When the caller can read
   * the commit (it has the clone), it passes the committed paths and the gate
   * uses them. Without them the gate falls back to inspecting the directory,
   * which is only sound for a tree nothing has built in.
   */
  committedFiles?: string[];
  /**
   * Refuse to judge the deliverable unless the run compared it to the task.
   *
   * On, every outcome other than `checked` is a refusal: no brief, a task
   * reference handed in as one, and a brief that names nothing resolvable all
   * mean nothing was compared, and a caller that asked for the brief to be
   * checked is not served by a scored run that never read it.
   *
   * Off by default: scoring a tree with no brief is how the calibration corpus
   * and a bare `verify <repo>` work, and those runs are not claiming to have
   * checked a task.
   */
  requireBrief?: boolean;
  /**
   * The brief's own bytes, as the client wrote them. This is what gets judged
   * against: `requirements` is the text the criterion review reads, and a caller
   * that has the document hands it here so the same bytes are both hashed and
   * read.
   */
  brief?: string | Uint8Array;
  /**
   * The commitment the task was created with, read from the chain by the caller.
   *
   * When this is present the run is bound to a task, and a brief that does not
   * hash to it is refused (`brief_unbound`) instead of scored: a pass that was
   * never compared to the task reads exactly like one that was. Absent means the
   * caller is scoring a tree with no task behind it - the calibration corpus, a
   * bare `verify <repo>` - and nothing about a brief is claimed.
   */
  briefCommitment?: BriefCommitment;
}

// ─── Policy ──────────────────────────────────────────────────

/** Bump whenever a change here could move a score. It is part of the evidence hash. */
/**
 * 3.1.0 adds the secrets gate and the deliverable hash. A tree that carries a
 * live credential used to lose two points off a three-point signal, which left
 * a leaked key at 96/100 and still releasable. It is now a gate: weight 0, so it
 * earns nothing, and failing it forces the fail band.
 *
 * 3.2.0 replaces the code_substance line count with logic inside function and
 * method bodies, and requires the suite to touch the code it is measuring. A
 * 60-line floor on any source line refused a small, complete module and passed a
 * large file of constants; the measure was size, not substance.
 *
 * 3.4.0 stops the public surface from passing on a language it cannot read. The
 * measure read py, go, rs, sol and the ESM/CommonJS shapes, and every other file
 * fell through to those shapes, matched nothing and counted as a tree offering no
 * public callables: for a C, C++, Java or C# tree the surface was 0 of 0, the
 * floor was min(3, 0), and test_substance's public-surface clause passed
 * unconditionally on exactly the trees it could not judge. Those files are now
 * named as unread, the gate reports `evaluated: false` with the language that went
 * unread, the run carries a `public_surface_not_measured` refusal, and the band is
 * inconclusive when that gap is the only thing between the tree and a pass. A
 * recognised language with zero public callables - a module of exported constants
 * - is still a legitimate 0-of-0 pass.
 *
 * 3.3.0 gives test_substance the public surface. A suite that names two callables
 * of forty passed a gate whose whole job is test quality, and the tree-wide
 * fraction code_substance states cannot carry that rule: it counts private helpers
 * and control-flow keywords, it reads no Go or Rust definition, and the corpus's
 * own good case `monorepo` names three of forty exports per package. The gate now
 * requires three public callables named, or the whole surface when it is smaller
 * than three.
 */
export const ENGINE_VERSION = "covenant-verifier/3.4.0";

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
  // Disqualifying, never partial credit: a failed secrets gate forces the fail
  // band on its own, and a passed one adds nothing to the fail-band ceiling.
  secrets: 0,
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
 * REVIEWABLE_LOGIC_FLOOR = 20: below this there is no logic to review, whatever
 * the tests assert. It counts lines inside function and method bodies, not every
 * non-comment line, because that is what "logic to review" means and a line
 * count is not. The old floor was 60 of any source line: a 60-line file of
 * exported constants cleared it with nothing to review in it, and a 39-line
 * module that parses durations failed it with eight passing tests, nineteen real
 * assertions and every other gate green. A scoped task - which is what a worker
 * is actually paid for - produces exactly that small, complete module, so the
 * floor that refused it was refusing the work the protocol exists to pay for.
 * Twenty lines of function body is more than a stub can reach without writing a
 * function, and far less than any real deliverable needs.
 */
const ASSERTION_FLOOR = 12;
const EXECUTED_TEST_FLOOR = 3;
const REVIEWABLE_LOGIC_FLOOR = 20;
/**
 * PUBLIC_CALLABLE_FLOOR = 3, and never more than the surface itself.
 *
 * The rule is `exercised >= min(3, total)`: a suite must name three public
 * callables, or every one of them when the package offers fewer than three. It is
 * the same reasoning as EXECUTED_TEST_FLOOR - one is an accident, three is a suite -
 * applied to the surface rather than to the test file.
 *
 * It is deliberately not a fraction. A fraction on this measure refuses a large
 * package with thin coverage, which is a real defect, but it also refuses every
 * small library with a wide API and two tested functions, which is the size
 * threshold that code_substance's floor was rewritten to stop producing. The
 * corpus makes the choice concrete: `monorepo` is a good case whose two packages
 * name three of forty exports each, so any fraction above eight percent refuses a
 * deliverable the corpus calls legitimate. Three absolute names refuses the
 * suite that proves two callables of forty and passes three of forty, which is the
 * line the corpus already draws. What it does not do is refuse a hundred-function
 * package with three tested functions; that shape is named as a blind spot rather
 * than bought with a rule that refuses honest small work.
 */
const PUBLIC_CALLABLE_FLOOR = 3;

const CLONE_TIMEOUT_MS = 120_000;
const INSTALL_TIMEOUT_MS = 240_000;
const BUILD_TIMEOUT_MS = 180_000;
const TEST_TIMEOUT_MS = 300_000;

/**
 * Shared package caches: one directory each for npm, pip, go, cargo, maven and
 * gradle, reused between runs.
 *
 * NOT fixed, on purpose. A stale or poisoned entry here can change what a build
 * resolves, which is the same class of bug as the per-tree virtualenv that used to
 * be reused: the result of a run depending on what an earlier run left behind.
 * Wiping them per run would make every verification a full download, and how slow
 * the verifier is for every user is a decision, not a bug fix. Named here so the
 * risk is written down where the code that has it lives. */
/**
 * Where the shared dependency caches live.
 *
 * Overridable so a harness can give each run, and each side of a run, its own root: cold is
 * then a property of the root having just been created rather than of a delete having worked.
 * Read at call time, not at import time, because the harness sets it per side.
 */
function cacheRoot(): string {
  const override = process.env.COVENANT_CACHE_ROOT;
  return override && override.trim() ? override : join(tmpdir(), "covenant-verify-cache");
}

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
export async function cloneRepo(url: string, commit?: string): Promise<string> {
  assertSafeRepoUrl(url);
  if (commit !== undefined && !COMMIT_RE.test(commit)) {
    throw new Error(`Invalid commit: expected a 7-40 character hex sha`);
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "covenant-verify-"));
  const env = networkEnv(tmpDir);
  const git = async (args: string[]) => {
    const run = await runCommand("git", args, { timeoutMs: CLONE_TIMEOUT_MS, env });
    if (run.timedOut) throw new Error(`git ${args[0]} timed out`);
    if (run.status !== 0) {
      const err = run.stderr ? run.stderr.slice(0, 500) : "";
      throw new Error(`git ${args[0]} failed (${run.status}): ${err}`);
    }
    return run.stdout ? run.stdout.toString() : "";
  };

  // Sequential: these three share one .git directory, and running them
  // concurrently is exactly the lock error CI caught ("could not lock config
  // file .../.git/config").
  if (commit) {
    await git(["init", "-q", tmpDir]);
    await git(["-C", tmpDir, "fetch", "--depth", "1", url, commit]);
    await git(["-C", tmpDir, "checkout", "-q", "--detach", "FETCH_HEAD"]);
  } else {
    await git(["clone", "--depth", "1", "--single-branch", url, tmpDir]);
  }
  return tmpDir;
}

async function resolveHeadCommit(dir: string): Promise<string | null> {
  try {
    const run = await runCommand("git", ["-C", dir, "rev-parse", "HEAD"], { timeoutMs: 15000 });
    if (run.status !== 0) return null;
    const sha = run.stdout.trim();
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
    const result = await scoreRepository(repoDir, { repoUrl, requirements, commit: options.commit, depth });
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
export async function scoreRepository(dir: string, options: ScoreOptions = {}): Promise<VerificationResult> {
  const depth = options.depth ?? "standard";
  // One re-probe of the sandbox per scoring run, not per step: see sandboxFailure.
  beginSandboxRun();
  // The brief's bytes are what the commitment is over, so when the caller has
  // them they are also the text the criterion review reads. One document, not
  // two copies that can drift.
  const requirements =
    options.brief === undefined
      ? options.requirements ?? ""
      : typeof options.brief === "string"
        ? options.brief
        : Buffer.from(options.brief).toString("utf8");
  const repoUrl = options.repoUrl ?? dir;

  // ── the brief, bound to the task ───────────────────────────
  // This runs before anything about the tree is read, and before the sandbox and
  // toolchain refusals below: an unbound brief is a fact about the task, not
  // about this host or this tree, and a run that cannot say which document it is
  // judging must not come back with a number that reads as a judgement. The
  // design's rule (docs/verifier-v4-design.md §9) is a refusal, not a verdict.
  let briefBinding: ReturnType<typeof bindBrief> | null = null;
  if (options.briefCommitment) {
    briefBinding = bindBrief(options.brief ?? options.requirements, options.briefCommitment);
    if (briefBinding.status === "unbound") {
      return refusalResult({
        code: "brief_unbound",
        detail: briefBinding.detail,
        recommendation:
          briefBinding.reason === "no_brief"
            ? `Hand the verifier the brief the task was created with; it must hash to ${options.briefCommitment.hash}`
            : "Score the deliverable against the brief the task was created with, or create a new task whose commitment matches the work",
        repoUrl,
        commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
        deliverableHash: hashTree(dir),
        metrics: {
          brief_commitment: options.briefCommitment.hash,
          brief_source: options.briefCommitment.source,
          brief_block: Number(options.briefCommitment.blockNumber),
          ...(briefBinding.actual ? { brief_actual: briefBinding.actual } : {}),
        },
        commands: [],
        secretFindings: [],
      });
    }
  }

  const files = walk(dir);
  // A Rust crate keeps its tests inline, under #[cfg(test)], so a file is test
  // code by its content as well as its name. Without this an honest crate shows
  // no test files and no assertions and fails the substance floors.
  const testFiles = files.filter(
    (f) => isTestFile(f) || (f.endsWith(".rs") && (readText(join(dir, f)) ?? "").includes("#[cfg(test)]"))
  );
  const sourceFiles = files.filter((f) => isSourceFile(f) && !isTestFile(f));

  // A tree that ships its own node_modules, a build output directory or a
  // virtualenv is not a deliverable that can be scored honestly: those paths can
  // carry a fake runner, a fake interpreter or a prebuilt artefact. Refuse it
  // by name rather than silently hashing around it.
  const vendoredRunner = vendoredRunnerSpec(dir);
  if (vendoredRunner) {
    const deliverableHash = hashTree(dir);
    return {
      score: INCONCLUSIVE_SCORE,
      verdict: "partial",
      band: "inconclusive",
      gates: [
        {
          id: "runner",
          passed: false,
          weight: 0,
          detail: `the tree resolves ${vendoredRunner.name} from ${vendoredRunner.spec}`,
          reason: `a deliverable may not supply its own test runner (${vendoredRunner.name}: ${vendoredRunner.spec}); the verifier runs the runner it installed`,
        },
      ],
      signals: [],
      checks: [],
      summary: `Score: ${INCONCLUSIVE_SCORE}/100 (inconclusive). The tree supplies its own test runner.`,
      recommendations: ["Depend on the runner from the registry, not a local path, and resubmit"],
      evidenceHash: createHash("sha256")
        .update(canonicalJson({ engine: ENGINE_VERSION, repoUrl, commit: await resolveHeadCommit(dir) ?? options.commit ?? null, deliverableHash, runner: vendoredRunner }))
        .digest("hex"),
      engineVersion: ENGINE_VERSION,
      repoUrl,
      commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
      metrics: { runner: vendoredRunner.name },
      // The binary files this refusal by name; the engine wrote the same fact as prose
      // and left the code out, so the two documents described one refusal in two shapes.
      refusalCode: "vendored_runner",
      refusals: [
        {
          code: "vendored_runner",
          detail: `a deliverable may not supply its own test runner (${vendoredRunner.name}: ${vendoredRunner.spec}); the verifier runs the runner it installed`,
        },
      ],
      deliverableHash,
      commands: [],
      secretFindings: [],
      inconclusiveReason: `the tree supplies its own test runner (${vendoredRunner.name}: ${vendoredRunner.spec}), so execution cannot be trusted`,
      timestamp: Date.now(),
    };
  }

  const shipped = options.committedFiles
    ? FORBIDDEN_DIRS.filter((d) => options.committedFiles!.some((f) => f === d || f.startsWith(`${d}/`)))
    : await committedVendoredDirs(dir);
  if (shipped.length > 0) {
    const deliverableHash = hashTree(dir);
    return {
      score: INCONCLUSIVE_SCORE,
      verdict: "partial",
      band: "inconclusive",
      gates: [
        {
          id: "tree",
          passed: false,
          weight: 0,
          detail: `the tree ships ${shipped.join(", ")}`,
          reason: `a deliverable may not commit ${shipped.join(", ")}: those paths can carry a prebuilt artefact or a fake tool`,
        },
      ],
      signals: [],
      checks: [],
      summary: `Score: ${INCONCLUSIVE_SCORE}/100 (inconclusive). The tree ships ${shipped.join(", ")}.`,
      recommendations: [`Remove ${shipped.join(", ")} from the tree and resubmit`],
      evidenceHash: createHash("sha256")
        .update(canonicalJson({ engine: ENGINE_VERSION, repoUrl, commit: await resolveHeadCommit(dir) ?? options.commit ?? null, deliverableHash, shipped }))
        .digest("hex"),
      engineVersion: ENGINE_VERSION,
      repoUrl,
      commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
      metrics: { shipped: shipped.join(",") },
      deliverableHash,
      commands: [],
      secretFindings: [],
      inconclusiveReason: `the tree ships ${shipped.join(", ")}, which cannot be scored as a deliverable`,
      refusalCode: "vendored_tree",
      refusals: [
        {
          code: "vendored_tree",
          detail: `a deliverable may not commit ${shipped.join(", ")}: those paths can carry a prebuilt artefact or a fake tool`,
        },
      ],
      timestamp: Date.now(),
    };
  }

  // No sandbox means no score. The fallback runs the deliverable as an ordinary
  // child of the verifier: same user, same filesystem, /proc/<pid>/environ
  // readable, network reachable. A host that holds a key must never take that
  // path, so the run is inconclusive rather than scored.
  if (!sandboxAvailable()) {
    const deliverableHash = hashTree(dir);
    return {
      score: INCONCLUSIVE_SCORE,
      verdict: "partial",
      band: "inconclusive",
      gates: [
        {
          id: "sandbox",
          passed: false,
          weight: 0,
          detail: "bubblewrap is not available on this host",
          reason:
            "no sandbox: the deliverable would run with the verifier's environment, filesystem and network",
        },
      ],
      signals: [],
      checks: [],
      summary: `Score: ${INCONCLUSIVE_SCORE}/100 (inconclusive). No sandbox is available, so nothing was executed.`,
      recommendations: ["Install bubblewrap (bwrap) on the verifier host, or run the verifier where it exists"],
      evidenceHash: createHash("sha256")
        .update(canonicalJson({ engine: ENGINE_VERSION, repoUrl, commit: await resolveHeadCommit(dir) ?? options.commit ?? null, deliverableHash, sandbox: false }))
        .digest("hex"),
      engineVersion: ENGINE_VERSION,
      repoUrl,
      commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
      metrics: { sandbox: "none" },
      deliverableHash,
      commands: [],
      secretFindings: [],
      // The same code and the same sentence the binary files for this condition: `same` compares
      // the reason, and an engine reason of "" against the binary's "sandbox" is a DIFF on every
      // row of a host with no bubblewrap.
      refusalCode: "sandbox",
      refusals: [
        {
          code: "sandbox",
          detail: "bubblewrap is not available on this host, so nothing was executed",
        },
      ],
      inconclusiveReason: "bubblewrap is not available on this host, so nothing was executed",
      timestamp: Date.now(),
    };
  }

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
  const reviewableLoc = countCallableLines(dir, sourceFiles);
  metrics.reviewable_loc = reviewableLoc;

  // ── the brief: does the tree do what the task asked ───────
  // One criterion, one symbol, one edge, from the same walk and the same test
  // file list the score uses. A finding here is reported, never scored: v0 adds
  // no gate and no points, so a run that passed before this ran still passes.
  const briefReview = reviewBrief(dir, requirements, files, testFiles);
  if (briefReview.reason === "not_a_brief" || briefReview.reason === "names_nothing") {
    // A criterion the verifier could not resolve is never silently skipped, so it
    // says so where a human reading the verifier's output will see it. `no_brief`
    // is quiet here because a caller that supplied nothing has already said so;
    // the auto-verifier reports its own missing brief per task.
    console.warn(`[verifier] brief criterion not checked: ${briefReview.note}`);
  }

  // ── the tree itself: deliverable hash and live credentials ─
  const deliverableHash = hashTree(dir);
  // A hardcoded development default is reported, not failed: the tool that ships it
  // publishes it, so the tree is not leaking a secret, and the row says plainly that the
  // tree does this. The list is shared with the binary - one file, so the two engines
  // cannot drift - and adding a value to it only ever downgrades a finding to this
  // notice, never makes anything invisible.
  const secretFindings = await scanForSecrets(dir, files);
  metrics.secrets = secretFindings.length;
  // A listed development default is reported in `notices` as well as being an "info"
  // finding: the same fact in the same field the binary puts it in, so the two documents
  // can be read the same way.
  // The same walk the secrets scan uses, not the scorer's file list: the key that
  // prompted this was in `audit/`, which the scorer's list does not carry, and a notice
  // that only looks where the score looks is a notice that misses the file.
  const publishedNotices = publishedDevKeysIn(dir, walkAll(dir)).map((k) => ({
    code: "published_development_key",
    detail: `${k.path} hardcodes a development key that ${k.publisher} publishes as a default; it is not a live credential and does not fail the tree, but a reader should know it is there`,
  }));

  // ── execution: install, build, test ───────────────────────
  const plan = await detectPlan(dir, files, options.install !== false);
  // What the plan decided the tree is, on the row rather than only in the code that read it.
  //
  // The family is the plan's judgement about which runner this tree has, and the two engines
  // make it independently. Recording it is what lets a reader see a disagreement instead of
  // inferring one from a gate's prose: a row that says `vitest` on one side and `other` on the
  // other names which plan is wrong, where a row that only disagrees on a verdict does not.
  metrics.plan_family = plan.family;
  metrics.ecosystem = plan.ecosystem;

  // A toolchain this host does not have is the verifier's condition, not the
  // deliverable's. Without this the plan runs a binary that is not installed, the
  // command comes back ENOENT, and the build and test gates score an honest tree
  // into the fail band for the machine it was scored on. The Rust binary refuses
  // the same way: 45, inconclusive, gates empty, the toolchain named.
  if (plan.fetchCommand) {
    const { file, provider } = plan.fetchCommand;
    return refusalResult({
      code: "tree_command_during_fetch",
      detail: `the tree's ${file} sets credential-provider = ${provider}, which is a program cargo runs during the fetch - the one step that has the network - so this tree would run code of its own choosing before anything was built`,
      recommendation: "Remove the credential-provider from the tree's cargo config, or use one of cargo's built-in cargo: providers",
      repoUrl,
      commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
      deliverableHash,
      metrics,
      commands: [],
      secretFindings,
    });
  }
  if (plan.toolchainTooOld) {
    const { manifest, required, found } = plan.toolchainTooOld;
    metrics.ecosystem_manifest = manifest;
    return refusalResult({
      code: "ecosystem_toolchain_too_old",
      detail: `this tree declares ${required} as its minimum in ${manifest}, and the go toolchain on this host is ${found}, so it cannot be built here: no step that could fetch a newer toolchain has the network`,
      recommendation: "Install a newer go toolchain on the verifier host, or run the verifier with dependency installation enabled so the toolchain can be fetched",
      repoUrl,
      commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
      deliverableHash,
      metrics,
      commands: [],
      secretFindings,
    });
  }
  if (plan.dependenciesUnavailable) {
    const { ecosystem, reason } = plan.dependenciesUnavailable;
    if (ecosystem === "rust") metrics.ecosystem_manifest = "Cargo.toml";
    return refusalResult({
      code: "dependencies_unavailable",
      detail: `this tree cannot be built or tested in this run: ${reason}`,
      recommendation: "Run the verifier with dependency installation enabled, or vendor the dependencies into the tree",
      repoUrl,
      commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
      deliverableHash,
      metrics,
      commands: [],
      secretFindings,
    });
  }
  if (plan.missingToolchain) {
    const { ecosystem, tool, manifest } = plan.missingToolchain;
    // The tree's own manifest chose this ecosystem, so the refusal says so: it is
    // still not the worker's failure, but it is not purely the host's condition
    // either, and a reader has to be able to see which half is which.
    metrics.ecosystem_manifest = manifest;
    return refusalResult({
      code: "ecosystem_toolchain_missing",
      detail: `this tree declares ${manifest}, so the run is ${ecosystem}, but no ${ecosystem} toolchain (\`${tool}\`) is installed on this host, so it cannot be built or tested here`,
      recommendation: `Install the ${ecosystem} toolchain (\`${tool}\`) on the verifier host, or run the verifier where it exists`,
      repoUrl,
      commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
      deliverableHash,
      metrics,
      commands: [],
      secretFindings,
    });
  }

  let environmentError: string | null = null;
  if (plan.rejectedSpec) {
    // A dependency the project declares cannot be installed safely. The suite
    // may still run without it, but the run cannot claim to have reproduced the
    // project's environment, so it is inconclusive rather than a pass.
    // The reason names what the guard actually refuses rather than only that it
    // refused: a path, a VCS URL or a direct archive reference in either list would
    // run the tree's own code on the way to building it, and a build that silently
    // drops one of the tree's own requirements is a mechanism that declined to act
    // and left no trace.
    environmentError = `dependency spec \`${plan.rejectedSpec}\` is not a bare package name - it is a path, a VCS URL or a direct archive reference, any of which would run the tree's own code on the way to building it - so it was not installed; the run cannot prove the suite`;
  }
  let build: GateReport;
  // Initialised, not merely declared. Every arm below assigns it, and the type checker still
  // found a path that reaches the gates without one - which means there is a path, whether or
  // not this branch can name it. Rather than a cast that hides the question, the value it
  // starts as is a gate that says in words that no suite was run, so a row that ever reaches
  // the gates this way says so instead of failing to compile or reading as a passed gate.
  let tests: GateReport = {
    id: "tests_execute",
    evaluated: false,
    passed: false,
    weight: GATE_WEIGHTS.tests_execute,
    detail: "no suite was run for this tree, so the tests gate was not evaluated",
    reason: "the run reached the gates without running a suite, which is a gap in this engine rather than a property of the tree",
  };
  // The command that actually ran the suite. The plan's own command is what the
  // tree declares, and on a tree whose script is `node --test test/` that is not
  // always the invocation that works: the evidence command is the one the suite
  // gate proved, so mutation runs the same thing.
  let mutationCommand: Command | undefined;
  let executed = 0;
  let failedTests = 0;
  let buildOutput = "";
  // The build's exit status, for the one case the output cannot express on its own: a shell
  // reports a missing command as 127, and the command it names is the evidence.
  let buildExitCode: number | null = null;
  let beforeBuild: Map<string, string> = new Map();
  let testOutput = "";
  /**
   * The codes this run files for a tree that broke a rule, as opposed to a host that
   * could not do something.
   *
   * The binary files these on `refusals`; the engine wrote the same fact into the gate
   * detail as prose and left the code out, so two documents described one failure in two
   * shapes and a client could not treat them the same way. Same fact, same field, both
   * engines.
   */
  const ruleRefusals: { code: string; detail: string }[] = [];
  /**
   * The host could not start a sandbox, and that is the verifier's condition rather than
   * the tree's.
   *
   * A namespace limit is a threshold, so at enough concurrency bwrap fails with words
   * about disk space and every step after it fails the same way. Scoring that would file
   * a host fact as a verdict about the deliverable, which is the defect this code exists
   * to close - and a sentence alone would close nothing, because the compared fields
   * would still be empty. So the code goes into `refusals` AND `refusalCode` beside the
   * prose, and the band comes out inconclusive through `environmentError`, which never
   * computes a score.
   */
  let environmentRefusalCode: string | null = null;
  const fileSandboxFailure = (run: { sandboxFailed?: boolean; stderr: string }, where: string): boolean => {
    if (run.sandboxFailed !== true) return false;
    const said = run.stderr.trim().split("\n")[0] ?? "";
    environmentRefusalCode = "sandbox_unavailable";
    environmentError = `the sandbox could not start on this host while ${where} (${said}), so nothing this tree did was measured here; it is not scored rather than failed`;
    ruleRefusals.push({ code: "sandbox_unavailable", detail: environmentError });
    return true;
  };
  // The tree's own declaration was refused before anything ran, and that is a refusal in its
  // own right: the run declined because of what the tree wrote, not because of the host. It
  // is filed here rather than where the spec is rejected because the list does not exist yet
  // at that point - and a fact held only in a sentence is a refusal a reader of the row
  // cannot see. The binary files the same code for the same condition.
  if (plan.rejectedSpec) {
    ruleRefusals.push({
      code: "dependency_spec_rejected",
      detail: environmentError ?? `dependency spec \`${plan.rejectedSpec}\` is not a bare package name, so it was not installed`,
    });
  }
  const commands: CommandEvidence[] = [];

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
    // Three numbers, and they are three different questions:
    //   planned   - what the plan said this tree needs
    //   attempted - steps this run actually invoked, whatever came back
    //   steps     - steps that exited 0, which is what "installs that happened" means
    // The middle one is not derivable from the other two, and the row cannot be honest
    // without it: a step refused at the namespace check and a step that exited non-zero
    // both leave `steps` short of `attempted`, and a loop that stopped before invoking the
    // next step leaves `attempted` short of `planned`. A row carrying only successes reads
    // zero after a refused attempt, which is exactly the ambiguity that let the
    // install-namespace notice claim nothing had been installed on rows where everything had.
    const installPlanned = plan.install.length;
    let installAttempted = 0;
    let installSteps = 0;
    const recordInstallMetrics = () => {
      metrics.install_planned = installPlanned;
      metrics.install_attempted = installAttempted;
      metrics.install_steps = installSteps;
    };
    for (const step of plan.install) {
      // Dependency resolution needs the network, so it cannot use the fully
      // unshared namespace — but it does not need the host either. A package's
      // build backend (setup.py, a pyproject backend) runs here, where /home,
      // the verifier's keys and /var/tmp are out of reach.
      const sandboxOptions = {
        cwd: step.cwd,
        timeoutMs: INSTALL_TIMEOUT_MS,
        ...(step.binds ? { extraBinds: step.binds } : {}),
        ...(step.roBinds ? { extraRoBinds: step.roBinds } : {}),
        ...(step.env ? { env: step.env } : {}),
      };
      const run = step.network
        ? await runIsolatedWithNetwork(step.cmd, step.args, sandboxOptions)
        : await runIsolatedAsync(step.cmd, step.args, sandboxOptions);
      commands.push(commandEvidence("install", step, run));
      // Counted before the outcome is read: this is "the step was invoked", not "the step
      // succeeded". Everything below this line is about what came back.
      installAttempted += 1;
      if (fileSandboxFailure(run, `installing dependencies (\`${step.cmd} ${step.args.join(" ")}\`)`)) {
        // The host could not start a sandbox, so the install is not what failed and the
        // dependency must not be named as the cause. The same field the step paths use,
        // so the install lane and the build lane cannot describe the same host differently.
        recordInstallMetrics();
        break;
      }
      if (!run.namespaced) {
        // The attempt fact, filed where the row can compare it. The step was invoked and the
        // host would not give it a namespace, so what it changed cannot be told apart from
        // what the tree shipped. A notice rather than a refusal: this run still says what it
        // found, and this is the machine it found it on. The binary files the same code for
        // the same condition, so the row can say which side's install lane the host stopped.
        publishedNotices.push({
          code: "install_namespace_required",
          detail: `install step \`${step.cmd} ${step.args.join(" ")}\` was attempted and the host would not give it an install namespace (${run.stderr || "bubblewrap is unavailable"}), so what it changed cannot be told apart from what the tree shipped`,
        });
        environmentError = `dependency install cannot run without the install namespace (${run.stderr || "bubblewrap is unavailable"})`;
        recordInstallMetrics();
        break;
      }
      if (!run.ok) {
        const output = `${run.stdout}\n${run.stderr}`;
        // Egress is computed for every failed install step, before any refusal can
        // return, so a refusal can never be a way to erase the record of an
        // attempt: "we could not score this, and it tried to reach github.com" is
        // true where "this is a host condition" alone would be false.
        const egress = detectAttemptedEgress(output);
        const egressRecord = (key: string) => {
          if (egress.length === 0) return;
          metrics[key] = JSON.stringify(
            egress.map((e) => ({ ...e, command: `${step.cmd} ${step.args.join(" ")}` }))
          );
        };
        // A native module cannot be compiled here: the step that builds it runs
        // without a network, so prebuild-install has nowhere to fetch a binary
        // from and node-gyp cannot fetch its headers. Nothing about that is the
        // worker's fault, and scoring it as a failed suite would say the code does
        // not work when the truth is that this sandbox cannot install it.
        //
        // The claim is corroborated from the tree, not from the log: npm names the
        // package whose script failed, and that package must declare a native build
        // in its own manifest. A tree that prints a native-build failure into its
        // install output is not a native module, and does not get the refusal.
        const native = step.network ? null : nativeModuleNeedsNetwork(dir, output);
        const optionality = native
          ? dependencyOptionality(dir, native.module, native.ownerDir, step.cwd)
          : "required";
        if (native && optionality === "required") {
          const where = native.hosts.length > 0 ? native.hosts.join(" and ") : "the network";
          metrics.native_module = native.module;
          // The fetch belongs to the native build, not to the tree: prebuild-install
          // asks github.com for a binary and node-gyp asks nodejs.org for headers,
          // and both are what the sandbox refuses. It is recorded, under its own
          // name, so nothing is erased and nothing is misfiled as a supply-chain
          // attempt either.
          egressRecord("native_build_egress");
          recordInstallMetrics();
          return refusalResult({
            code: "ecosystem_native_build_needs_network",
            detail: `the tree depends on ${native.module}, a native module that has to be compiled on this host, and compiling it needs ${where}; the sandbox that installs a deliverable has no network, so ${native.module} could not be installed and nothing was executed${egress.length > 0 ? `; the install step also tried to reach ${[...new Set(egress.map((e) => e.host))].join(" and ")} and that attempt is recorded` : ""}`,
            recommendation: `Make the suite run without ${native.module}: ship a prebuilt binary for this platform, provide a pure-JS fallback, or move it to optionalDependencies so the suite passes without it. This verifier has no offline mirror for native builds`,
            repoUrl,
            commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
            deliverableHash,
            metrics,
            commands,
            secretFindings,
          });
        }
        if (native) {
          // The tree declared the module optional, or no manifest in it claims the
          // module at all: the suite is expected to run without it, so nothing is
          // refused and build and test decide the score. The failed build is still
          // recorded under its own name, so a reader can see the tree was not
          // installed as declared and that the score was earned without it.
          metrics.native_module = native.module;
          egressRecord("native_build_egress");
        }
        if (step.optional) {
          // An install script that failed offline is not the worker's fault for
          // scoring, but WHY it failed matters: a script that tried to reach the
          // network is how a supply-chain payload phones home. The two land in
          // different fields so a blocked fetch is never filed as a missing binary.
          // An optional dependency that is itself optional for the tree is the
          // tree's own design: the suite is expected to run without it, so it
          // continues to the build and the tests, exactly as before this guard.
          egressRecord("attempted_egress");
          if (egress.length === 0) {
            metrics.optional_install_failed = `${step.cmd} ${step.args.join(" ")} exit ${run.exitCode}`;
          }
          continue;
        }
        egressRecord("attempted_egress");
        // A step that failed for want of a spec this run had already refused is the same
        // fact wearing a different coat: the cause is the tree's declaration, and filing
        // both would give one defect two names on one row. The binary has always kept the
        // first and dropped the second; this is the engine doing the same, rather than
        // overwriting the sentence a reader needs with the one that follows from it.
        if (!plan.rejectedSpec) {
          environmentError = `dependency install failed (${step.cmd} ${step.args.join(" ")} exit ${run.exitCode})`;
          // Named, not absorbed. The binary has filed this code since the install loop
          // existed and the engine only set environmentError, so a tree whose install step
          // exited non-zero read inconclusive-45 with no reason on this side and
          // dependency_install_failed on the other. It stayed invisible for as long as such
          // a tree was never installed; typescript-zod was the first one scored with its
          // install on (batch 4) and the row went DIFF on the reason and nothing else.
          //
          // The condition is the binary's own, and it is narrow on purpose: the install
          // step itself exited non-zero. Nothing downstream of a successful install may
          // carry this code - a build that exits 127 for a tool the tree never had is a
          // build failure, and the build gate says so.
          ruleRefusals.push({ code: "dependency_install_failed", detail: environmentError });
        }
        break;
      }
      // Counted only when the step succeeded, which is what the binary's install_steps
      // means: "installs that happened", not "attempts made". A failed install is arm (c)
      // and is refused by the install-failure predicate above; the guard on the build arms
      // is what keeps that refusal from being overwritten, not this counter.
      installSteps += 1;
    }
    recordInstallMetrics();

    if (plan.build) {
      beforeBuild = snapshotTree(dir);
      const run = await runInSandbox(plan.build, BUILD_TIMEOUT_MS);
      buildOutput = `${run.stdout}\n${run.stderr}`;
      buildExitCode = run.exitCode ?? null;
      commands.push(commandEvidence("build", plan.build, run));
      const exited = run.ok && !run.timedOut;
      // The host's own failure is named before anything reads the exit status, as the
      // install, declaration, suite and plan lanes already do. It was not: the binary
      // refuses this step on a namespace failure - note_home_failure runs at the build arm -
      // and the engine scored the same step as a failed build, so a saturated host produced
      // a DIFF neither tree could explain. The gate is left unevaluated rather than failed:
      // a build that never started is not a build that failed.
      const buildHostFailed = fileSandboxFailure(
        run,
        `running the build (\`${plan.build.cmd} ${plan.build.args.join(" ")}\`)`
      );
      // An exit code proves a process ran, not that anything was built. A build
      // counts when it changed the tree, or when it ran a compiler or type checker
      // (which may write nothing: `node --check` compiles in memory). A script
      // that exits 0 and does neither - `true`, `sh -c 'exit 0'` - is a no-op.
      //
      // One decision, not two. The gate is a single fact - this tree compiles - and
      // it is decided once, from the declared build's exit status AND from the
      // proof that something was compiled. It used to be decided twice in
      // sequence: the exit status set `passed`, then a second block inside
      // `if (build.passed)` could only downgrade it. Both halves then failed the
      // same trees, so deleting either one left the other still failing them, and a
      // mutation could take out half the guard with the corpus none the wiser.
      const proof = buildHostFailed ? null : await proveCompiled(dir, plan, beforeBuild);
      const passed = proof !== null && exited && proof.proven;
      // What a failed build's output is evidence of, recorded beside the exit code:
      // rust-broken-build reads the same gates whether rustc rejected the source or
      // the build died on a read-only CARGO_HOME. A build that passed carries none,
      // because there is nothing to discriminate.
      // A pass says "none" because there is nothing to classify; a failure carries what
      // it was. Written as one value so a failure cannot be recorded as a pass.
      const buildOutcome: { passed: true } | { passed: false; diagnostic: BuildDiagnostic } | null = buildHostFailed
        ? null
        : passed
          ? { passed: true }
          : { passed: false, diagnostic: buildDiagnostic(buildOutput) };
      if (buildOutcome !== null) {
        metrics.build_diagnostic = buildOutcome.passed ? "none" : buildOutcome.diagnostic;
      }
      build = buildHostFailed
        ? {
            id: "build",
            evaluated: false,
            passed: false,
            weight: GATE_WEIGHTS.build,
            detail: "the sandbox could not start on this host, so the build did not run",
            reason:
              "sandbox_unavailable: the host could not start a sandbox, which is the verifier's condition rather than the tree's",
          }
        : {
        id: "build",
        passed,
        weight: GATE_WEIGHTS.build,
        detail: `${plan.build.cmd} ${plan.build.args.join(" ")} -> exit ${run.exitCode}${run.timedOut ? " (timed out)" : ""}${run.outputLimit ? " (output limit exceeded)" : ""}; ${proof!.detail}`,
        reason: passed
          ? undefined
          : !exited
            ? run.outputLimit
              ? "the build printed more than the 16MB output limit and was killed"
              : firstFailure(buildOutput) || "the build did not exit 0"
            : proof!.reason,
          };
    } else {
      // A tree with nothing to build still fails the build gate, and a failed gate
      // carries what the failure was. Leaving the field unset let the comparison read it
      // as "none" - the value that means the build passed - on five corpus rows where the
      // gate had failed. Nothing to compile is not a compiler rejecting the source, so it
      // is `environment`, which is what the binary says for the same trees.
      metrics.build_diagnostic = buildDiagnostic("");
      build = {
        id: "build",
        passed: false,
        weight: GATE_WEIGHTS.build,
        detail: "no build step and no compile step found",
        reason: "nothing in the repository can be built or compiled, so a build cannot be proven",
      };
    }

    // A build that fails on a module the tree declares, on a run that did not
    // install, is this run's limitation and not the tree's defect: the dependency
    // exists in the manifest and was not fetched. It reads as the refusal the
    // toolchain case already reads as, naming the module and the manifest, so a
    // reader can tell "cannot build" from "cannot build without its dependencies".
    //
    // The other half is the control: a module the manifest does not declare stays a
    // build failure, because a tree that imports something it never declared is
    // broken. Without that half this rule would excuse any build failure that
    // mentions a module.
    // The flag decides, not the number of install steps that ran: a tree with nothing to
    // install plans no step, and reading that as "this run did not install" would refuse a
    // tree that was allowed to install everything it declared.
    // What this run knows about the tree's dependencies, decided here rather than read
    // off the run's flag. `options.install` says what the RUN was allowed to do; whether
    // the tree declares dependencies is a fact about the TREE, and the two were being
    // read as one. A tree that declares nothing, scored on a run that was not allowed to
    // install, printed "not found", exited 127 and was excused as a limitation of the
    // run: a verdict about the tree escaping through a fact about the invocation.
    const declares = declaresDependencies(dir, files);
    // Nothing downstream of the install may overwrite the install's own verdict: if the loop
    // already filed a refusal - the install ran and failed, or the host could not give it a
    // namespace - that is this run's answer about the install, and the build arms must not
    // replace it. The counter below counts successes, like the binary's install_steps, so
    // this guard is what keeps a failed install from reading as "nothing was installed".
    const installVerdictFiled = environmentError !== null || ruleRefusals.length > 0;
    const declaredButNotInstalled = declares !== null && !installVerdictFiled && installSteps === 0;

    // A command the PLAN supplied that is not on this host is a toolchain condition: the
    // verifier chose to run it, so the verifier owns whether it exists. This arm is
    // checked before the tree's excuses so nothing downstream can reach it, and it must
    // never become a verdict about the tree - blaming a real project for a gap in our own
    // image is the worst direction this verifier can fail in.
    if (!build.passed && buildExitCode === 127) {
      const command = missingCommandIn(buildOutput);
      if (command !== null && planSuppliedCommand(plan.build?.cmd ?? null, command)) {
        metrics.build_missing_command = command;
        metrics.build_diagnostic = "environment";
        return refusalResult({
          code: "ecosystem_toolchain_missing",
          detail: `the build step the verifier planned could not run \`${command}\`, which this run supplies rather than the tree's own script naming it, so it is the host's condition and not the tree's`,
          recommendation: `Install \`${command}\` on the verifier host, or run the verifier where it exists`,
          repoUrl,
          commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
          deliverableHash,
          metrics,
          commands,
          secretFindings,
        });
      }
    }
    if (!build.passed && declaredButNotInstalled) {
      const missing = missingModuleIn(buildOutput);
      const manifest = missing === null ? null : declaredDependency(dir, missing, failingFileIn(buildOutput));
      if (missing !== null && manifest !== null) {
        metrics.build_missing_declared_module = missing;
        metrics.build_missing_module_manifest = manifest;
        return refusalResult({
          code: "dependencies_unavailable",
          detail: `the build failed on \`${missing}\`, which ${manifest} declares, and this run did not install dependencies`,
          recommendation: "Run the verifier with dependency installation enabled, or vendor the dependencies into the tree",
          repoUrl,
          commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
          deliverableHash,
          metrics,
          commands: [],
          secretFindings,
        });
      }
    }

    // A build that dies on a command the shell cannot find is the same class, decided by
    // the install flag rather than by resolving which dependency would have provided the
    // command: on a run that did not install, the verifier cannot tell whether the tree
    // would have provided it, so it declines to judge. On a run that did install the same
    // exit 127 stays a build failure, because install happened and the command is still
    // absent - that tree is broken.
    if (!build.passed && declaredButNotInstalled && buildExitCode === 127) {
      const command = missingCommandIn(buildOutput);
      if (command !== null) {
        metrics.build_missing_command = command;
        metrics.build_diagnostic = "environment";
        return refusalResult({
          code: "dependencies_unavailable",
          detail: `the build could not run \`${command}\`, and this run did not install dependencies, so the verifier cannot tell whether the tree would have provided it`,
          recommendation: "Run the verifier with dependency installation enabled",
          repoUrl,
          commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
          deliverableHash,
          metrics,
          commands: [],
          secretFindings,
        });
      }
    }

    // Text is not proof of execution. A declared test command that is not a
    // recognised runner can print any summary it likes, so it is refused before
    // it runs rather than believed afterwards. (The full fix is a reporter we
    // launch ourselves writing machine-readable results outside the tree; this
    // closes the "node -e console.log('Tests 999 passed')" shape today.)
    const declaredTest = declaredTestScript(dir);
    if (plan.testRefusal) {
      plan.test = null;
      metrics.test_command_refused = plan.testRefusal;
    }
    // A declaration is only the sanctioned path when no runner of ours applies;
    // with one, the unrecognised script is still refused and the runner is used.
    const declarationApplies = !reporterFor(plan) && readEvidenceDeclaration(dir) !== null;
    if (plan.test && declaredTest !== null && !startsWithRunner(declaredTest) && !declarationApplies) {
      plan.test = null;
      metrics.test_command_refused = declaredTest;
    }

    // A make plan runs the project's own recipe, and a recipe is a shell script: a
    // tree whose `test` target echoes a build line and runs a script it never
    // compiled used to count three executed tests. Unless the recipe builds a
    // program and runs the program it built, it is refused by name, exactly like an
    // unrecognised test script - the same rule the binary applies, so the two
    // engines judge a Makefile the same way.
    if (plan.test && plan.ecosystem === "make") {
      const makeFile = plan.makeFile;
      if (!makeFile || !makefileTestRunsABuiltSuite(readText(join(dir, makeFile)) ?? "")) {
        plan.test = null;
        metrics.test_command_refused = "make test";
      }
    }

    // A tree that brings its own runner declares it at the root, but only when no
    // runner of ours applies. A recognised suite keeps the verifier's own reporter:
    // the framework's binary emitting events on our pipe is the strongest evidence
    // there is, and a declaration must not be a way to opt out of it by writing one
    // file. The declaration is for ava, tap, bun, a shell suite - projects with no
    // reporter we know.
    const recognisedRunner = plan.test ? reporterFor(plan) : null;
    const declaration = recognisedRunner ? null : readEvidenceDeclaration(dir);

    if (declaration) {

      // The tree brought its own runner. The declaration chooses the channel
      // and nothing else: the verifier runs the command itself, on its own pipe,
      // with its own token, and judges the result from that tally.
      // The declaration the tree brought. Its command runs here, not above.
      const token = randomBytes(16).toString("hex");
      const run = await runIsolatedAsync(declaration.command[0]!, declaration.command.slice(1), {
        cwd: dir,
        timeoutMs: TEST_TIMEOUT_MS,
        evidence: true,
        env: { COVENANT_EVIDENCE_FD: "3", COVENANT_EVIDENCE_TOKEN: token },
      });
      testOutput = `${run.stdout}\n${run.stderr}`;
      commands.push(commandEvidence("test", { cmd: declaration.command[0]!, args: declaration.command.slice(1), cwd: dir }, run));
      // The host's own failure is named before anything reads the pipe. A declaration whose
      // command never started would otherwise be judged on output that does not exist, and
      // the judgement would blame the tree for the machine - which is the whole defect.
      const hostFailed = fileSandboxFailure(run, "running the declared suite");
      const tally = parseEvidence(run.evidence ?? "", token);
      // The suite that ran is the declaration's command, so the probe measures that
      // command and not plan.test, which is null on a tree that declares no test
      // script. The number is reported beside the gates and fails nothing: a script
      // the tree wrote can be made to look like it kills mutants, so its mutation
      // resistance is not evidence either way.
      // A suite that never started is not a suite to probe: the mutation clause would
      // otherwise score a tree on a command the host refused to run.
      if (!hostFailed) {
        mutationCommand = {
          cmd: declaration.command[0]!,
          args: declaration.command.slice(1),
          cwd: dir,
          env: { COVENANT_EVIDENCE_FD: "3", COVENANT_EVIDENCE_TOKEN: token },
        };
      }
      const decision = hostFailed
        ? null
        : judgeDeclaredEvidence({
            declaration,
            tally,
            exitOk: run.ok && !run.timedOut,
            listing: new Set(testFiles),
            exists: (p: string) => existsSync(join(dir, p)),
          });
      if (decision === null) {
        // The sandbox could not start: the refusal is already filed with its code, the band is
        // inconclusive, and there is nothing here to judge the tree by. The gate says that in
        // words rather than leaving `false` to be skimmed as a failed suite.
        metrics.declaration_not_judged = "sandbox_unavailable";
        tests = {
          id: "tests_execute",
          evaluated: false,
          passed: false,
          weight: GATE_WEIGHTS.tests_execute,
          detail: "the sandbox could not start on this host, so the declared suite did not run",
          reason:
            "sandbox_unavailable: the host could not start a sandbox, which is the verifier's condition rather than the tree's",
        };
      } else if (decision.ok) {
        // A heuristic bounded by text, and reported as one: the count it caps against
        // comes from reading the test files, so a comment can move it. It carries no
        // gate on its own, and instrumented coverage is the replacement.
        //
        // A self-reporting suite cannot claim more tests than the tree declares. The
        // events are the tree's own, so a script that emits four hundred case lines
        // naming one real test file would otherwise satisfy the executed-test floor
        // with one assertion behind it. test_substance already counts the
        // declarations; this is the same count read as a ceiling.
        executed = Math.min(decision.executed, testCases);
        failedTests = decision.failed;
        if (executed < decision.executed) {
          metrics.executed_capped_by_declarations = `${executed} of ${decision.executed}`;
        }
      }
      if (decision !== null && !decision.ok) {
        ruleRefusals.push({ code: decision.condition, detail: decision.reason });
        // What the run actually reported, before the refusal discounts it. `executed_tests`
        // below stays what scoring counted - a refused declaration must not satisfy the
        // assertions gate - but the two are different facts and a row that shows only the
        // credited number says nothing ran when four tests ran and passed.
        metrics.executed_before_refusal = tally.executed;
        metrics.failed_before_refusal = tally.failed;
      }
      if (decision !== null) {
        // Nothing here is judged when the sandbox could not start: the refusal is filed
        // with its code, the band is inconclusive, and the gate is left unevaluated rather
        // than failing a tree that never ran.
        metrics.execution_evidence = "declared";
        metrics.evidence_events = tally.cases.length;
        metrics.evidence_rejected = tally.rejected;
        metrics.executed_tests = executed;
        metrics.failed_tests = failedTests;
        tests = {
          id: "tests_execute",
          passed: decision.ok,
          weight: GATE_WEIGHTS.tests_execute,
          detail: decision.ok
            ? `declared ${declaration.command.join(" ")} -> exit ${run.exitCode}, ${executed} executed, ${decision.failed} failed (evidence: ${tally.cases.length} events)${executed < decision.executed ? `, capped at the ${testCases} test declarations the tree has` : ""}`
            : `declared ${declaration.command.join(" ")} -> refused: ${decision.condition}`,
          reason: decision.ok ? undefined : `${decision.condition}: ${decision.reason}`,
        };
      }
    } else if (plan.workspaceSuites?.length) {
      // A workspace chain is one suite per workspace, each with its own runner, so it is
      // run as such: the reporter that workspace's script calls for, in that workspace's
      // directory, counts summed. Running the chain as one npm command reads whichever
      // summary reaches stdout first and credits the tree with that much of its suite.
      const lines: string[] = [];
      const refusedSuites: string[] = [];
      let anyOk = true;
      for (const suite of plan.workspaceSuites) {
        const suiteDir = join(dir, suite.dir);
        if (suite.script.startsWith("refused:")) {
          const named = suite.script.slice("refused:".length);
          refusedSuites.push(suite.name);
          lines.push(`${suite.name}: runs \`${named}\`, which names another script, and this verifier follows one hop; named here rather than counted`);
          continue;
        }
        const suitePlan: Plan = {
          ...plan,
          family: nodeFamily(suite.script),
          test: { cmd: "npm", args: ["test"], cwd: suiteDir },
          testScript: suite.script,
        };
        const kind = reporterFor(suitePlan);
        if (!kind) {
          refusedSuites.push(suite.name);
          lines.push(`${suite.name}: runs \`${suite.script}\`, and the verifier has no reporter it can attach to that runner; named here rather than read as zero`);
          continue;
        }
        const suiteToken = randomBytes(16).toString("hex");
        const command = await evidenceCommand(suitePlan, kind, suiteToken);
        const run = await runIsolatedAsync(command.cmd, command.args, {
          cwd: command.cwd,
          timeoutMs: TEST_TIMEOUT_MS,
          ...(command.binds ? { extraBinds: command.binds } : {}),
          ...(command.roBinds ? { extraRoBinds: command.roBinds } : {}),
          evidence: true,
          ...(command.env ? { env: command.env } : {}),
        });
        commands.push(commandEvidence("test", command, run));
        if (fileSandboxFailure(run, `running ${suite.name}`)) {
          // The sandbox never started, so this suite did not fail - it did not run. Its
          // events are not counted, the run is inconclusive through environmentError, and
          // the loop goes on so the row still names every suite the tree has.
          anyOk = false;
          continue;
        }
        const tally = parseEvidence(run.evidence ?? "", suiteToken);
        executed += tally.executed;
        failedTests += tally.failed;
        if (!run.ok) anyOk = false;
        const said = !run.ok && (run.stderr.trim() || run.stdout.trim())
          ? `, said: ${(run.stderr.trim() || run.stdout.trim()).slice(-300).replace(/\n/g, " ")}`
          : "";
        lines.push(`${suite.name}: ${suite.script} -> exit ${run.exitCode}, ${tally.executed} executed, ${tally.failed} failed${said}`);
      }
      metrics.executed_tests = executed;
      metrics.failed_tests = failedTests;
      metrics.execution_evidence = "pipe";
      metrics.workspace_suites = plan.workspaceSuites.length;
      if (refusedSuites.length > 0) metrics.workspace_suites_named = refusedSuites.join(", ");
      const ran = executed > 0;
      const passed = anyOk && failedTests === 0 && ran;
      tests = {
        id: "tests_execute",
        passed,
        weight: GATE_WEIGHTS.tests_execute,
        detail: lines.join("; "),
        reason: passed
          ? undefined
          : !ran
            ? "no workspace suite executed a single test"
            : failedTests > 0
              ? `${failedTests} executed tests failed across the workspace chain`
              : "a workspace suite did not exit 0",
      };
    } else if (plan.test) {
      // Execution is proven by a file our own invocation of the runner wrote,
      // outside the tree. stdout is a claim; the reporter file is evidence.
      const runner = recognisedRunner;
      const usesToolchain = runner === "vitest-json" || runner === "jest-json" || runner === "mocha-json";
      const tampered = usesToolchain && await ensureToolchain() !== null && !toolchainIntact();
      if (tampered) {
        tests = {
          id: "tests_execute",
          passed: false,
          weight: GATE_WEIGHTS.tests_execute,
          detail: `the verifier's own toolchain changed since it was installed (${TOOLCHAIN_DIR})`,
          reason:
            "the runner the verifier installed no longer matches what it installed, so no result from it can be trusted and the deliverable is not scored",
        };
      } else if (runner && usesToolchain && !await ensureToolchain()) {
        tests = {
          id: "tests_execute",
          passed: false,
          weight: GATE_WEIGHTS.tests_execute,
          detail: "the verifier's own runner toolchain is unavailable",
          reason: "the verifier could not install its own runner, so it will not run the deliverable's",
        };
      } else if (runner) {
        // Evidence of execution comes from a pipe the verifier opened and reads
        // itself: per-test events from a reporter the verifier supplies, plus the
        // exit status its own wait returned. There is no report file for the tree
        // to rewrite, and a runner that prints a summary without emitting events
        // executed nothing.
        const token = randomBytes(16).toString("hex");
        const command = await evidenceCommand(plan, runner, token);
        mutationCommand = command;
        const run = await runIsolatedAsync(command.cmd, command.args, {
          cwd: command.cwd,
          timeoutMs: TEST_TIMEOUT_MS,
          ...(command.binds ? { extraBinds: command.binds } : {}),
          ...(command.roBinds ? { extraRoBinds: command.roBinds } : {}),
          evidence: true,
          ...(command.env ? { env: command.env } : {}),
        });
        testOutput = `${run.stdout}\n${run.stderr}`;
        commands.push(commandEvidence("test", command, run));
        const hostFailed = fileSandboxFailure(run, `running the ${plan.family} suite`);
        const mutated = usesToolchain && !toolchainIntact();
        const tally = parseEvidence(run.evidence ?? "", token);
        metrics.execution_evidence = "pipe";
        metrics.evidence_events = tally.cases.length;
        metrics.evidence_rejected = tally.rejected;
        if (hostFailed) {
          // A gate that could not be judged does not fail the tree: the sandbox never
          // started, so the suite did not run, and the band is inconclusive through
          // environmentError. Left as the first branch so the rest of the chain cannot
          // read the empty pipe as a suite that executed nothing.
          tests = {
            id: "tests_execute",
            evaluated: false,
            passed: false,
            weight: GATE_WEIGHTS.tests_execute,
            detail: "the sandbox could not start on this host, so the suite did not run",
            reason: "sandbox_unavailable: the host could not start a sandbox, which is the verifier's condition rather than the tree's",
          };
        } else if (mutated) {
          tests = {
            id: "tests_execute",
            passed: false,
            weight: GATE_WEIGHTS.tests_execute,
            detail: `the verifier's toolchain changed during the run (${TOOLCHAIN_DIR})`,
            reason:
              "the runner directory was modified while the deliverable ran, so its report is not evidence of anything",
          };
        } else if (tally.cases.length === 0 && tally.end === null) {
          tests = {
            id: "tests_execute",
            passed: false,
            weight: GATE_WEIGHTS.tests_execute,
            detail: `${command.cmd} ${command.args.join(" ")} -> exit ${run.exitCode}, no evidence events on the verifier's pipe`,
            reason:
              "the runner emitted no test events on the verifier's pipe, so nothing was executed that the verifier can see (a custom reporter or a wrapped runner fails closed here)",
          };
        } else {
          executed = tally.executed;
          failedTests = tally.failed;
          metrics.executed_tests = executed;
          metrics.failed_tests = failedTests;
          const ran = executed > 0;
          const passed = run.ok && !run.timedOut && failedTests === 0 && ran;
          // A zero from a suite that could not collect is not a suite that ran nothing.
          const collectErr = ran ? null : collectionFailure(run.exitCode, `${run.stdout}\n${run.stderr}`, plan.family);
          if (collectErr) ruleRefusals.push({ code: "test_collection_failed", detail: collectErr });
          // The third cause, named rather than left as the fallback - and named in the
          // gate's reason, not in refusals. A refusal is what the verifier could not do;
          // this is what it concluded. Putting a verdict in the refusals array is a
          // category error, and it made the row differ between the engines four ways,
          // because a verdict is filed where the judgement happens and a refusal where the
          // verifier gave up, and those are different places by design.
          const zeroReason = !collectErr && !ran
            ? `suite_executed_nothing: ${plan.family} exited ${run.exitCode} and executed 0 tests${failedTests > 0 ? `, ${failedTests} failed` : ""}`
            : null;
          tests = {
            id: "tests_execute",
            passed,
            weight: GATE_WEIGHTS.tests_execute,
            detail: `${command.cmd} ${command.args.join(" ")} -> exit ${run.exitCode}, ${executed} executed, ${failedTests} failed (evidence: ${tally.cases.length} events)`,
            reason: passed
              ? undefined
              : collectErr
                ? `test_collection_failed: ${collectErr}`
                : zeroReason
                  ? zeroReason
                  : failedTests > 0
                    ? `${failedTests} executed tests failed`
                    : firstFailure(testOutput) || "the test command did not exit 0",
          };
        }
      } else {
        // A script that delegates (a monorepo root, make, go, cargo, maven) has no
        // reporter we can point at a file, so this path still reads the summary.
        const run = await runInSandbox(plan.test, TEST_TIMEOUT_MS);
        testOutput = `${run.stdout}\n${run.stderr}`;
        commands.push(commandEvidence("test", plan.test, run));
        const tally = tallyTests(testOutput, plan.family);
        executed = tally.executed;
        failedTests = tally.failed;
        metrics.executed_tests = executed;
        metrics.failed_tests = failedTests;
        metrics.execution_evidence = "stdout";
        // go's number is events, not cases: `go test -v` prints one --- PASS/FAIL
        // line for a subtest and another for its parent, so a single test with two
        // subtests reads as three. Both engines count it the same way on purpose -
        // parity across the two implementations is worth more than a prettier
        // number in one of them - so the field says what it counts instead of
        // pretending to count cases. Known work: count cases in both engines in the
        // same commit, which means changing the binary's event handling too.
        if (plan.family === "go") metrics.go_test_events = executed;
        const ran = executed > 0;
        const passed = run.ok && !run.timedOut && failedTests === 0 && ran;
        // Same distinction on the summary path: a script that delegates still has to say
        // why it executed nothing. The naming goes in the gate's reason and nowhere else -
        // a verdict is not a refusal. Every family here has a tally, so an unreadable
        // reporter does not reach this branch; a tree with no recognised runner is refused
        // earlier, at the plan stage, as test_command_refused.
        const collectErr = ran ? null : collectionFailure(run.exitCode, testOutput, plan.family);
        if (collectErr) ruleRefusals.push({ code: "test_collection_failed", detail: collectErr });
        const zeroReasonSummary = !collectErr && !ran
          ? `suite_executed_nothing: ${plan.family} exited ${run.exitCode} and executed 0 tests${failedTests > 0 ? `, ${failedTests} failed` : ""}`
          : null;
        tests = {
          id: "tests_execute",
          passed,
          weight: GATE_WEIGHTS.tests_execute,
          detail: `${plan.test.cmd} ${plan.test.args.join(" ")} -> exit ${run.exitCode}, ${executed} executed, ${failedTests} failed${run.timedOut ? ", timed out" : ""}${run.outputLimit ? ", output limit exceeded" : ""}`,
          reason: passed
            ? undefined
            : collectErr
              ? `test_collection_failed: ${collectErr}`
              : zeroReasonSummary
                ? zeroReasonSummary
                : failedTests > 0
                  ? `${failedTests} executed tests failed`
                  : firstFailure(testOutput) || "the test command did not exit 0",
        };
      }
    } else {
      const refused = metrics.test_command_refused;
      tests = {
        id: "tests_execute",
        passed: false,
        weight: GATE_WEIGHTS.tests_execute,
        detail: typeof refused === "string" ? `test command refused: ${refused}` : "no test command found",
        reason:
          typeof refused === "string"
            ? `the declared test command (\`${refused}\`) is not a recognised test runner, so execution cannot be proven from its output`
            : "the repository declares no test command, so no test was executed",
      };
      // Filed as a code, not only as a gate sentence: a refusal the row cannot see is one a
      // reader cannot check, and the compared reason was empty on both sides of three rows
      // that refused the command. The binary files the same code for the same condition.
      if (typeof refused === "string") {
        ruleRefusals.push({ code: "test_command_refused", detail: refused });
      }
    }
  }

  // ── evidence that the suite proves the logic ──────────────
  // Only for trees small enough that a line count could be padded cheaply, and
  // only when the suite passed: a suite that already failed proves nothing about
  // what a mutant would have done.
  let mutation: MutationEvidence | undefined;
  const suiteCommand = mutationCommand ?? plan.test;
  if (suiteCommand && tests.passed) {
    mutation = await mutationEvidence(dir, suiteCommand, sourceFiles, testFiles);
    metrics.mutation_attempted = mutation.attempted;
    metrics.mutation_killed = mutation.killed;
    // The control edit is a number, not a footnote: a kill here is the one fact
    // that says the kills above cannot be told apart from a byte comparison, and a
    // verifier that refused without counting it would be reporting a zero.
    if (mutation.control) {
      metrics.mutation_control = mutation.control.state;
      if (mutation.control.state === "killed") metrics.mutation_control_edit = `${mutation.control.file}:${mutation.control.line + 1}`;
    }
  }
  // A suite that fails on an edit which changes no token is watching bytes, not
  // behaviour: `prettier --check`, `eslint`, `black --check`, `gofmt -l`, a hash of
  // the source. Its mutation kills are then a byte comparison, and the verifier
  // cannot tell that apart from a suite that asserts nothing - so it refuses by
  // name and bands inconclusive instead of scoring either way. The retry is the
  // baseline's: only a second failure is evidence.
  if (mutation?.control?.state === "killed") {
    return refusalResult({
      code: "control_mutant_killed",
      detail: `the suite failed on an edit that adds one blank line between two top-level statements in ${mutation.control.file}:${mutation.control.line + 1}, twice (${mutation.control.detail}), so a mutation kill in this tree cannot be told apart from a comparison of its source bytes`,
      recommendation: "Make the suite assert behaviour rather than the exact bytes of the source, or run the formatting check outside the test command",
      repoUrl,
      commit: await resolveHeadCommit(dir) ?? options.commit ?? null,
      deliverableHash,
      metrics,
      commands: [],
      secretFindings,
    });
  }
  // A tree with no test script and no declaration ran nothing, and a clause that
  // never ran is not satisfied: a tree with no tests has not shown that its code is
  // substantial. A tree whose suite ran and failed is a different fact, and
  // tests_execute already carries it.
  const nothingRanAtAll = suiteCommand === undefined;

  // The surface the suite is about, measured once for the report and read by
  // test_substance. Additive: the tree-wide fraction code_substance states is
  // computed as it was and its gate is untouched.
  const surface = publicSurface(dir, sourceFiles, testFiles);
  metrics.public_callables = surface.total;
  metrics.exercised_public_callables = surface.exercised;
  // A file in a language this measure does not read makes the count a partial one.
  // The clause is then not evaluated, rather than passing on a denominator that
  // left those files out: a C tree of forty functions used to read as 0 of 0 and
  // satisfy a gate whose whole job is to ask whether the suite exercises the code.
  const surfaceUnmeasured = surface.unread.length > 0;
  if (surfaceUnmeasured) metrics.public_surface_unread = surface.unread.join(",");
  if (surface.files === 0 || surface.total === 0) metrics.public_surface_absent = true;
  // A denominator of zero is not a satisfied fraction: `0 >= min(FLOOR, 0)` is true,
  // which made "the suite reaches every callable the tree offers" out of "the tree
  // offers nothing to reach". The binary carried the same expression and the same
  // vacuous pass.
  const publicFloor = Math.min(PUBLIC_CALLABLE_FLOOR, surface.total);
  const publicOk = surface.total > 0 && surface.exercised >= publicFloor;
  // A tree with nothing to exercise is a state, not a pass and not a failure: the
  // clause cannot be judged, and the row says so by name.
  const surfaceAbsent = surface.files === 0 || surface.total === 0;

  // The clause gates again, and it gates on evidence rather than on an exit code.
  // Removing it took the calibration's margin with it: three hollow fixtures scored
  // 86, 87 and 88 against a good worst of 87, because this clause was the only gate
  // they ever failed. So it is back, with the two conditions that make it a
  // measurement: a mutant that dies at module load is stillborn and excluded, and a
  // kill requires a failing case event whose id names one of the tree's test files -
  // not merely a non-zero exit. A hash guard, a hang and an import-only suite all
  // produce an exit and no failing case, and none of them is a kill.
  const mutationOk =
    (mutation === undefined && !nothingRanAtAll) ||
    (mutation !== undefined &&
      mutation.tooSlow === undefined &&
      mutation.attempted > 0 &&
      mutation.killed >= Math.min(MUTATION_REQUIRED, mutation.attempted));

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
    // One module of real code is a deliverable. Requiring two files rejected an
    // honest single-module project with fourteen passing tests, which is exactly
    // the false negative this gate must not produce.
    //
    // Size is not substance, so the gate reads the logic lines inside functions
    // and methods rather than every source line, and it reads none of them when
    // no test file touches the repository's own code: a deliverable's substance
    // is the logic its suite proves, not the bytes that happen to be in the tree.
    passed: reviewableLoc >= REVIEWABLE_LOGIC_FLOOR && sourceFiles.length >= 1 && coupledTestFiles > 0 && mutationOk,
    weight: GATE_WEIGHTS.code_substance,
    detail: `${reviewableLoc} logic lines inside functions and methods (${sourceLoc} source lines across ${sourceFiles.length} files), ${coupledTestFiles} of ${testFiles.length} test files touch the repo's own code${
      mutation
        ? `; mutation: ${mutation.tooSlow ? `not scored (${mutation.tooSlow})` : `${mutation.killed}/${mutation.attempted} mutants killed, drawn from ${mutation.exercisedCallables ?? "?"} of ${mutation.treeCallables ?? "?"} callables the suite exercises`}${mutation.groups.length > 0 ? ` [${mutation.groups.map((g) => `${g.label}, ${g.killed}/${g.attempted}, budget ${Math.round(g.budgetMs / 1000)}s${g.refused ? `, refused: ${g.refused}` : ""}`).join("; ")}]` : ""}${mutation.survivors.length > 0 ? `, survivors ${mutation.survivors.slice(0, 3).join(", ")}` : ""}`
        : nothingRanAtAll
          ? "; mutation: not run (nothing ran), reported and not gating"
          : "; mutation: not run (no suite to run), reported and not gating"
    }`,
    reason: reviewableLoc >= REVIEWABLE_LOGIC_FLOOR && sourceFiles.length >= 1 && coupledTestFiles > 0 && mutationOk
      ? undefined
      : sourceFiles.length === 0
        ? "no source files at all, so there is nothing to review"
        : reviewableLoc < REVIEWABLE_LOGIC_FLOOR
          ? `only ${reviewableLoc} logic lines inside functions or methods, floor is ${REVIEWABLE_LOGIC_FLOOR} lines`
          : coupledTestFiles === 0
            ? "no test file touches the repository's own code, so nothing shows the suite exercises it"
            : mutation === undefined
              ? nothingRanAtAll
                ? "no test script and no declaration, so nothing ran and no mutant could be attempted: the clause is not satisfied"
                : "the suite did not pass, so no mutation could be attempted"
              : mutation.tooSlow
                ? mutation.tooSlow
                : mutation.attempted === 0
                  ? "no mutant could be attempted, so nothing shows the suite proves this logic"
                  : mutation.exhausted && mutation.killed < MUTATION_REQUIRED
                    ? `the mutation budget ran out after ${mutation.attempted} mutants with only ${mutation.killed} killed, so the suite is not shown to prove this logic`
                  : `only ${mutation.killed} of ${mutation.attempted} mutants were killed: the suite passes while the logic is broken (survivors ${mutation.survivors.slice(0, 3).join(", ")}), so it does not exercise it`,
  });

  const couplingRatio = testFiles.length > 0 ? coupledTestFiles / testFiles.length : 0;
  // A stray empty test file in a large suite is a smell; a suite made of them is
  // the fraud. The ratio is what the gate reads, and empty files never count
  // toward the assertion floor in the first place.
  const emptyRatio = testFiles.length > 0 ? emptyTestFiles / testFiles.length : 1;
  // The clauses this gate can actually read, computed once. An unread surface
  // must not upgrade a gate that failed on something it could read: turning
  // "1 of 2 test files contain no code" into "could not be evaluated" is the
  // third answer used as an excuse, and it loses the finding the client needs.
  // Only when every readable clause passes does the unread one decide the band.
  const restOk =
    testFiles.length > 0 &&
    emptyRatio <= 0.2 &&
    testCases >= EXECUTED_TEST_FLOOR &&
    couplingRatio >= 0.5;
  const substance = testSubstanceOutcome(surfaceUnmeasured || surfaceAbsent, restOk, publicOk || surfaceAbsent);
  // The refusal belongs to the case where the clause is the only thing between the tree
  // and a pass, which is the binary's condition. Filing it on every tree with no surface
  // made eleven corpus rows differ: the binary stays silent when something else already
  // failed, and the two documents described one state in two shapes.
  const surfaceAbsentBlocker = substance.evaluated === false && surfaceAbsent;
  gates.push({
    id: "test_substance",
    ...(substance.evaluated === false ? { evaluated: false } : {}),
    passed: substance.passed,
    weight: GATE_WEIGHTS.test_substance,
    detail: `${testFiles.length} test files, ${emptyTestFiles} empty, ${testCases} test cases, ${coupledTestFiles} touch the repo's own code (${Math.round(couplingRatio * 100)}%), ${surface.exercised} of ${surface.total} public callables named by the suite${
      surfaceUnmeasured
        ? ` (public surface not measured: ${surface.unread.join(", ")} not read by this measure)`
        : surface.files === 0
          ? " (no public surface recognised)"
          : ""
    }`,
    reason: (() => {
      if (substance.evaluated === false && surfaceAbsent)
        return "the tree exposes no public callable, so the clause is not evaluated (public_surface_absent)";
      if (substance.evaluated === false)
        return `the public surface was not measured: ${surface.unread.join(", ")} is a language this measure does not read, so the clause is not evaluated (public_surface_not_measured)`;
      if (testFiles.length === 0) return "no test files anywhere in the tree";
      if (emptyRatio > 0.2)
        return `${emptyTestFiles} of ${testFiles.length} test files contain no code`;
      if (testCases < EXECUTED_TEST_FLOOR) return `only ${testCases} test cases declared`;
      if (couplingRatio < 0.5)
        return `only ${coupledTestFiles} of ${testFiles.length} test files reference the repository's own code`;
      if (!publicOk)
        return `the suite names ${surface.exercised} of ${surface.total} public callables across ${surface.files} files; ${publicFloor} are required, so the deliverable is exercised in name only`;
      return undefined;
    })(),
  });

  // A live credential is disqualifying, not a quality deduction. The gate carries
  // no weight, so it can never earn credit; failing it drops the run into the
  // fail band whatever the other gates say. A worker whose deliverable leaks a
  // key has to fix the tree, not out-score the leak with documentation.
  // A published Hardhat default key is reported but does not fail the gate: it is
  // public by construction, and failing a repository for it blames a worker for a
  // constant their local chain printed at them. Everything else still fails.
  const liveFindings = secretFindings.filter((f) => (f.severity ?? "high") === "high");
  const infoFindings = secretFindings.filter((f) => f.severity === "info");
  gates.push({
    id: "secrets",
    passed: liveFindings.length === 0,
    weight: GATE_WEIGHTS.secrets,
    detail:
      liveFindings.length === 0
        ? infoFindings.length === 0
          ? "no live credential patterns in the tree"
          : `no live credential; ${infoFindings.length} published Hardhat default key(s) reported: ${infoFindings
              .slice(0, 3)
              .map((f) => `${f.file}:${f.line}`)
              .join(", ")}`
        : `${liveFindings.length} live credential(s): ${liveFindings
            .slice(0, 3)
            .map((f) => `${f.file}:${f.line} (${f.rule})`)
            .join(", ")}${liveFindings.length > 3 ? `, +${liveFindings.length - 3} more` : ""}`,
    reason:
      liveFindings.length === 0
        ? undefined
        : `${liveFindings.length} live credential(s) in the tree: ${liveFindings
            .map((f) => `${f.file}:${f.line} (${f.rule})`)
            .join(", ")}`,
  });

  // A gate that depends on the build's output cannot pass when the build gate failed.
  //
  // Assertions are a claim about what the tests established. A build that failed did not
  // produce the thing under test, so nothing was established, whatever the test output
  // contained. The gate is built from a static scan of the source plus a count from the
  // test step, and a count from a process that never produced a build is not evidence -
  // it also made the answer depend on which compiler printed the output.
  // A build that did not RUN is not a build that failed. When the host could not start the
  // sandbox the build gate is unevaluated, and downgrading assertions on it would file a false
  // claim about the tree ("nothing under test was built") for a fact about the host. The gate is
  // marked unevaluated with a sentence that says which happened; the binary does the same with
  // the same words, so the row reads the same on both sides.
  if (build.evaluated === false) {
    for (const g of gates) {
      if (g.id === "assertions") {
        g.evaluated = false;
        g.detail = `${g.detail}; the build did not run on this host, so assertions are not credited`;
      }
    }
  } else if (!build.passed) {
    for (const g of gates) {
      if (g.id === "assertions" && g.passed) {
        g.passed = false;
        g.detail = `${g.detail}; the build failed, so nothing under test was built and assertions are not credited`;
        g.reason = "the build failed, so the suite proved nothing about the tree";
      }
    }
  }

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
  // A caller that needs the brief checked says so. Without a brief there is
  // nothing to check the deliverable against, and a pass that was never compared
  // to the task reads exactly like one that was: the design's rule for a brief
  // the verifier cannot bind is a refusal, not a verdict (§9, brief_unbound).
  const briefUnbound = options.requireBrief === true && briefReview.reason !== "checked";
  const briefRefusalCode = briefReview.reason === "names_nothing" ? "brief_unresolved" : "brief_unbound";
  const briefUnboundReason = briefUnbound
    ? `nothing was compared to the task (${briefReview.note}), and this run requires the brief to be checked, so the deliverable was not judged`
    : null;

  // A clause that could not be evaluated is the third answer: not a pass, and not
  // a failure of the deliverable either. It only decides the band when nothing
  // that was judged failed - a tree that already failed a gate keeps its fail
  // band and its real partial credit, because the unread clause did not change
  // that outcome and discarding the verdict would throw away what was measured.
  const unevaluated = gates.filter((g) => g.evaluated === false);
  const unmeasuredRefusal =
    surfaceUnmeasured && unevaluated.length > 0 && gates.filter((g) => g.evaluated !== false).every((g) => g.passed)
      ? `the public surface could not be measured (${surface.unread.join(", ")} is not a language this measure reads), so the test_substance gate's public-surface clause was not evaluated and the deliverable is not passed`
      : null;

  let band: ScoreBand;
  let score: number;
  if (environmentError) {
    band = "inconclusive";
    score = INCONCLUSIVE_SCORE;
  } else if (briefUnboundReason) {
    band = "inconclusive";
    score = INCONCLUSIVE_SCORE;
  } else if (unmeasuredRefusal) {
    band = "inconclusive";
    score = INCONCLUSIVE_SCORE;
  } else if (surfaceAbsentBlocker && gates.every((g) => g.passed || g.evaluated === false)) {
    // The binary's rule, and it is the whole point of the state: a gate that could not be
    // judged does not fail the tree. Without this branch the engine read the same tree as
    // 35/fail where the binary read 45/inconclusive - the words matched and the band did
    // not, which is the divergence the corpus is here to catch and it caught this one
    // only because the reviewer read both.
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
  const summary = buildSummary({ score, band, gates, signals, requirements, executed, assertions, brief: briefReview });
  const recommendations = buildRecommendations(gates, signals, staticIssues);

  // Deterministic: no timestamp, no clock, no absolute temp path. The same tree
  // under the same engine version produces the same hash on every run.
  const evidenceHash = createHash("sha256")
    .update(
      canonicalJson({
        engine: ENGINE_VERSION,
        repoUrl,
        commit: options.commit ?? await resolveHeadCommit(dir) ?? null,
        deliverableHash,
        score,
        band,
        gates,
        signals,
        metrics,
        secrets: secretFindings,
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
    commit: options.commit ?? await resolveHeadCommit(dir) ?? null,
    metrics,
    deliverableHash,
    commands,
    secretFindings,
    briefReview,
    ...(publishedNotices.length > 0 ? { notices: publishedNotices } : {}),
    ...(environmentError
      ? { inconclusiveReason: environmentError, ...(environmentRefusalCode ? { refusalCode: environmentRefusalCode } : {}) }
      : {}),
    ...(briefUnboundReason ? { inconclusiveReason: briefUnboundReason, refusalCode: briefRefusalCode } : {}),
    ...(unmeasuredRefusal ? { inconclusiveReason: unmeasuredRefusal, refusalCode: "public_surface_not_measured" } : {}),
    ...(surfaceUnmeasured || surfaceAbsentBlocker || ruleRefusals.length > 0
      ? {
          refusals: [
            ...(surfaceAbsentBlocker
              ? [
                  {
                    code: "public_surface_absent",
                    detail: "the tree exposes no public callable, so whether the suite reaches its surface cannot be judged; the clauses that can be judged were",
                  },
                ]
              : []),
            ...(surfaceUnmeasured
              ? [
                  {
                    code: "public_surface_not_measured",
                    detail: `the public surface was not measured: ${surface.unread.join(", ")} is a language this measure does not read, so the ${surface.exercised} of ${surface.total} it did count is a partial surface`,
                  },
                ]
              : []),
            ...ruleRefusals,
          ],
        }
      : {}),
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
    ...(g.evaluated === false ? { evaluated: false } : {}),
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
  brief: BriefReview;
}): string {
  const { score, band, gates, signals, requirements, executed, assertions, brief } = input;
  const failed = gates.filter((g) => !g.passed && g.evaluated !== false);
  const unmeasured = gates.filter((g) => g.evaluated === false);
  const head = `Score: ${score}/100 (${band}). ${executed} tests executed, ${assertions} real assertions.`;
  // An unevaluated gate is not a failed one, and the summary is where a reader
  // decides whether the worker has work to do: saying "failed" about a clause the
  // verifier could not read would blame the deliverable for the measure's gap.
  const gateLine =
    failed.length === 0 && unmeasured.length === 0
      ? `All ${gates.length} gates passed.`
      : [
          failed.length === 0 ? "" : `${failed.length}/${gates.length} gates failed: ${failed.map((g) => `${g.id} (${g.reason ?? "failed"})`).join("; ")}.`,
          unmeasured.length === 0 ? "" : `${unmeasured.length} gate(s) not evaluated: ${unmeasured.map((g) => `${g.id} (${g.reason ?? "not evaluated"})`).join("; ")}.`,
        ]
          .filter(Boolean)
          .join(" ");
  const signalLine =
    band === "pass"
      ? `Ranked ${signals.reduce((s, x) => s + x.points, 0).toFixed(1)}/20 on quality signals.`
      : "";
  // Every report says what happened to the brief, because a clean score is read
  // as a pass on the task. "Not checked" is a sentence a reader can act on;
  // silence reads as "checked and fine".
  const briefLine =
    brief.reason === "checked" ? `Brief: ${brief.note}.` : `Brief: not checked (${brief.reason}), ${brief.note}.`;
  const requirementsLine = requirements.trim() ? `Requirements: ${requirements.trim()}.` : "";
  return [head, gateLine, signalLine, briefLine, requirementsLine].filter(Boolean).join(" ");
}

function buildRecommendations(gates: GateReport[], signals: SignalReport[], issues: string[]): string[] {
  const recs: string[] = [];
  for (const gate of gates) {
    // A clause the verifier could not read is not the worker's to fix; the run
    // says so instead of handing back a task that cannot be done.
    if (gate.evaluated === false) {
      recs.push(`The ${gate.id} gate could not be evaluated: ${gate.reason ?? "not evaluated"}`);
      continue;
    }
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
  /** Directories bound read-write into the namespace, for tooling kept outside the tree. */
  binds?: string[];
  /** Mounted read-only. A runner's own directory belongs here. */
  roBinds?: string[];
  /** Environment the runner needs (the evidence descriptor and token). */
  env?: Record<string, string>;
  /** A step whose failure is recorded but does not stop the run. */
  optional?: boolean;
  /**
   * True only for a fetch step that needs the network. Everything else runs with
   * the network namespace unshared, so a package's own build backend cannot reach
   * the host, a local service or the internet while it runs.
   */
  network?: boolean;
}

/**
 * What a plan runs its suite with.
 *
 * `other` is a member rather than an absence because the binary models it that way
 * (Family::Other) and a plan with no runner has to say something: the corpus compares
 * this field between the engines, and leaving it out meant every runnerless plan claimed
 * a family it did not have. It is the value the four no-runner plan constructors use.
 */
type TestFamily =
  | "node-tap"
  | "vitest"
  | "jest"
  | "mocha"
  | "pytest"
  | "unittest"
  | "go"
  | "cargo"
  | "maven"
  | "gradle"
  | "other";

interface Plan {
  ecosystem: "node" | "python" | "go" | "rust" | "java" | "make" | "none";
  /**
   * The make file this plan was built from, when it is a make plan.
   *
   * Carried rather than looked up again: the recipe gate has to read the file make
   * would build, and a second lookup agrees with the first only by where the code
   * sits. A tree with more than one make file is judged against the one the plan was
   * built from, whatever else is beside it.
   */
  makeFile?: string;
  /** A dependency spec that is not a bare package name, refused before pip sees it. */
  rejectedSpec?: string;
  /**
   * The toolchain this plan needs and this host does not have.
   *
   * A host condition, not a property of the deliverable: the plan's build and
   * test commands would run a binary that is not installed, come back ENOENT, and
   * score an honest tree into the fail band for the machine it was scored on. The
   * engine refuses instead, naming the toolchain, as the Rust binary does.
   */
  missingToolchain?: { ecosystem: string; tool: string; manifest: string };
  /**
   * The host has this ecosystem's toolchain, but the tree's own manifest proves it
   * needs a newer one and this run cannot fetch it. Both versions are carried,
   * because the refusal is only honest if a reader can check the comparison.
   */
  toolchainTooOld?: { manifest: string; required: string; found: string };
  /**
   * The tree's own cargo config names a program cargo would run during the fetch -
   * the one step with the network - so the tree is refused rather than run.
   */
  fetchCommand?: { file: string; provider: string };
  /**
   * A plan that exists but cannot be attempted in this run: a crate that declares
   * dependencies, in a run that does not fetch them.
   *
   * `cargo build --offline` against an empty CARGO_HOME cannot resolve a single
   * crate, so the build fails for a reason that has nothing to do with the tree.
   * Recording that as a build failure scores an honest crate into the fail band for
   * the network this run does not have; the refusal names the real reason, and the
   * Rust binary refuses the same way with the same code.
   */
  dependenciesUnavailable?: { ecosystem: string; reason: string };
  family: TestFamily;
  install: Command[];
  build: Command | null;
  test: Command | null;
  /** The scripts.test text, when the project declares one. */
  testScript?: string;
  /** A test command the plan could not resolve, with the reason it could not. */
  testRefusal?: string;
  /**
   * The suites a workspace chain names, resolved into the workspace each one runs in.
   *
   * `npm run test --workspace a && npm run test --workspace b` is two suites in two
   * directories with two runners, and running it as one npm command reads whichever
   * summary happens to appear on stdout. Each entry is one workspace's own script, and
   * the run executes them one at a time with the reporter that script calls for.
   */
  workspaceSuites?: { name: string; dir: string; script: string }[];
}

/**
 * Find the build and test commands the repository itself declares.
 *
 * "Declared" is the point: a test command that exists but is never invoked is not
 * evidence, so the gate runs the command the project says is its suite.
 */
/**
 * The refusal shape both host-condition guards share: 45, inconclusive, no gates,
 * and a reason code from the same vocabulary the Rust binary's `refusals[].code`
 * uses. A refusal is not a verdict on the deliverable, so it never carries a
 * failed gate a client could read as the worker's failure.
 */
/**
 * The module a failed build could not find, if its output names one.
 *
 * One shape per ecosystem, because the message is the compiler's: `Cannot find module
 * 'viem'` from tsc, `ModuleNotFoundError: No module named 'flask'` from python, Go's
 * two spellings, and rustc's crate and import forms. The first match is enough: a
 * build that fails on a missing module fails on the first one it reaches.
 */
function missingModuleIn(output: string): string | null {
  const patterns = [
    /Cannot find module '([^']+)'/,
    /Cannot find module "([^"]+)"/,
    // Node's ES module resolver says "package" rather than "module", and it is the
    // spelling a modern tree produces: `Cannot find package 'left-pad' imported from`.
    /Cannot find package '([^']+)'/,
    /Cannot find package "([^"]+)"/,
    /ModuleNotFoundError: No module named '([^']+)'/,
    /No module named '([^']+)'/,
    /cannot find package "([^"]+)"/,
    /no required module provides package ([^\s;]+)/,
    /can't find crate for `([^`]+)`/,
    /unresolved import `([^`]+)`/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(output);
    if (match) return match[1];
  }
  return null;
}

/**
 * The source file a build error names, when it names one.
 *
 * The point is to say which manifest declares the missing module, and in a monorepo
 * several do: the error comes from one workspace and the reader needs that workspace's
 * manifest, not the first one in the tree that happens to declare the same package.
 * tsc writes `src/a.ts(22,8)`, python writes `File "src/a.py", line 3`, and a bare path
 * before a colon covers the rest.
 */
function failingFileIn(output: string): string | null {
  const patterns = [
    /(?:^|\s)([\w./@-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|cs|rb|php|sol|m|c|cc|cpp|h|hpp))[(:]/,
    /File "([^"]+)", line \d+/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(output);
    if (match) return match[1];
  }
  return null;
}

/**
 * Whether this tree declares any dependency at all, and the manifest that says so.
 *
 * The build gate needs a fact about the TREE, not about the run. A tree that declares
 * dependencies and did not get them installed is the run's limitation; a tree that
 * declares none has no such limitation to blame, and its missing module or command is its
 * own failure. Read from the manifests rather than from the plan, because a plan built
 * without permission to install carries no install steps whatever the tree declares -
 * which is exactly the pair that was being confused.
 */
export function declaresDependencies(dir: string, files: string[]): string | null {
  for (const rel of files) {
    if (rel.split("/").some((part) => part === "node_modules" || part === ".git")) continue;
    const name = rel.split("/").pop() ?? rel;
    const text = readText(join(dir, rel));
    if (text === null) continue;
    let declares = false;
    if (name === "package.json") {
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        declares = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some((field) => {
          const map = json[field];
          return !!map && typeof map === "object" && Object.keys(map as object).length > 0;
        });
      } catch {
        declares = false;
      }
    } else if (name === "pyproject.toml") {
      let section = "";
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("[")) {
          section = trimmed.replace(/^\[|\]$/g, "");
          continue;
        }
        if (trimmed === "" || trimmed.startsWith("#")) continue;
        if (section === "project" && trimmed.startsWith("dependencies") && trimmed.includes("=")) {
          declares = !trimmed.endsWith("[]");
        }
        if (section === "tool.poetry.dependencies" && trimmed.includes("=") && !trimmed.startsWith("python")) {
          declares = true;
        }
      }
    } else if (name === "requirements.txt") {
      declares = text
        .split("\n")
        .some((line) => line.trim() !== "" && !line.trim().startsWith("#") && !line.trim().startsWith("-"));
    } else if (name === "Cargo.toml") {
      let section = "";
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("[")) {
          section = trimmed.replace(/^\[|\]$/g, "");
          continue;
        }
        if (
          trimmed.includes("=") &&
          !trimmed.startsWith("#") &&
          ["dependencies", "dev-dependencies", "build-dependencies"].includes(section)
        ) {
          declares = true;
        }
      }
    } else if (name === "go.mod") {
      declares = text.split("\n").some((line) => line.trim().startsWith("require ") || line.trim() === "require (");
    }
    if (declares) return rel;
  }
  return null;
}

/**
 * The tools this verifier supplies, as opposed to the ones a tree's own script names.
 *
 * Known limit, written down rather than left as an oversight: this is a vocabulary, so it
 * is a proxy for provenance. A plan whose build command names a tool outside this list
 * would be classified as tree-supplied and would land as a build failure about the tree.
 * Every plan this engine builds uses one of these, so the proxy holds for the plans that
 * exist; it is not a proof for the plans that might.
 */
const PLAN_SUPPLIED_TOOLS = new Set([
  "npm",
  "npx",
  "node",
  "make",
  "cargo",
  "rustc",
  "go",
  "mvn",
  "gradle",
  "pip",
  "pip3",
  "python",
  "python3",
  "cc",
  "gcc",
  "clang",
  "c++",
  "g++",
]);

/**
 * Whether the command a shell could not find is one the PLAN chose to run.
 *
 * The verifier owns the commands it plans and the toolchains it supplies; a 127 on one of
 * those is this host's condition and never a verdict about the tree. Everything else a
 * build cannot find was named by the tree's own script, which is the tree's failure.
 */
export function planSuppliedCommand(planBuildCmd: string | null, command: string): boolean {
  const name = (command.split("/").pop() ?? command).trim();
  // The first word of the plan's own command, not the whole string: a plan whose build is
  // `npm run build` supplies `npm`, and comparing the whole string could never fire for it.
  // Even so, this equality is a fast path and PLAN_SUPPLIED_TOOLS below is the rule that
  // actually decides - a reader should not take the plan command as load-bearing.
  const first = planBuildCmd === null ? null : (planBuildCmd.split(/\s+/)[0] ?? null);
  if (first !== null && first === name) return true;
  return PLAN_SUPPLIED_TOOLS.has(name);
}

/**
 * The command a shell said it could not find.
 *
 * A shell reports a missing command as exit 127 and names it: `sh: 1: tsc: not found`, or
 * bash's `tsc: command not found`. The command is the evidence, so it is read out and put
 * in the refusal rather than the exit code alone.
 */
function missingCommandIn(output: string): string | null {
  for (const line of output.split("\n")) {
    const notFound = /: not found\s*$/.exec(line);
    if (notFound) {
      const head = line.slice(0, notFound.index);
      const command = head.slice(head.lastIndexOf(":") + 1).trim();
      if (command && !command.includes(" ")) return command;
    }
    const commandNotFound = /: command not found\s*$/.exec(line);
    if (commandNotFound) {
      const head = line.slice(0, commandNotFound.index);
      const command = head.slice(head.lastIndexOf(":") + 1).trim();
      if (command && !command.includes(" ")) return command;
    }
  }
  return null;
}

/** The manifest key for a module name: the package root, without a subpath. */
function moduleRoot(name: string): string {
  const parts = name.split("/");
  if (name.startsWith("@") && parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

/**
 * Whether the tree's own manifest declares a dependency, and which manifest says so.
 *
 * A build that fails on a module the tree declares, on a run that did not install, is
 * the run's limitation: the dependency exists, it was not fetched. A build that fails
 * on a module the tree never declares is the tree's own error - it imports something it
 * does not depend on - and that stays a build failure. The distinction is the whole
 * rule, so this answers only the declared question and nothing about the failure.
 *
 * Every ecosystem is read by its own manifest, and a workspace monorepo is read through
 * its workspace manifests too: `viem` is declared in `packages/shared-types/package.json`
 * and not in the root, and a reader that only looked at the root would call a declared
 * dependency undeclared.
 */
function declaredDependency(dir: string, moduleName: string, failingFile?: string | null): string | null {
  const root = moduleRoot(moduleName);
  // A manifest whose directory holds the file the error came from is the one to name,
  // when there is more than one that declares the module.
  const nearest = (rel: string): boolean => {
    if (!failingFile) return false;
    const manifestDir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const candidate = manifestDir === "" ? failingFile : `${manifestDir}/${failingFile}`;
    try {
      return existsSync(join(dir, candidate));
    } catch {
      return false;
    }
  };
  let fallback: string | null = null;
  const readJson = (file: string): Record<string, unknown> | null => {
    try {
      return JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  // Every package.json in the tree, not only the root: a workspace package declares its
  // own dependencies, and that is where the missing module is usually named.
  for (const rel of walkAll(dir)) {
    if (!rel.endsWith("package.json")) continue;
    if (rel.split("/").includes("node_modules")) continue;
    const json = readJson(join(dir, rel));
    if (json === null) continue;
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const deps = json[field];
      if (deps && typeof deps === "object" && root in (deps as Record<string, unknown>)) {
        if (nearest(rel)) return rel;
        fallback = fallback ?? rel;
      }
    }
  }
  for (const rel of walkAll(dir)) {
    if (rel.split("/").includes("node_modules")) continue;
    if (rel.endsWith("go.mod")) {
      const text = safeRead(join(dir, rel));
      if (text && new RegExp(`(^|\\s)${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+v`, "m").test(text)) {
        if (nearest(rel)) return rel;
        fallback = fallback ?? rel;
      }
    }
    if (rel.endsWith("Cargo.toml")) {
      const text = safeRead(join(dir, rel));
      if (text && new RegExp(`^\\s*${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`, "m").test(text)) {
        if (nearest(rel)) return rel;
        fallback = fallback ?? rel;
      }
    }
    if (rel.endsWith("requirements.txt") || rel.endsWith("pyproject.toml")) {
      const text = safeRead(join(dir, rel));
      if (!text) continue;
      const name = root.toLowerCase().replace(/-/g, "_");
      if (new RegExp(`(^|[^A-Za-z0-9_.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_.-]|$)`, "im").test(text)) {
        if (nearest(rel)) return rel;
        fallback = fallback ?? rel;
      }
    }
  }
  return fallback;
}

/** Read a file, or null when it cannot be read. */
function safeRead(file: string): string | null {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}

function refusalResult(input: {
  code: string;
  detail: string;
  recommendation: string;
  repoUrl: string;
  commit: string | null;
  deliverableHash: string;
  metrics: Record<string, number | string | boolean>;
  commands: CommandEvidence[];
  secretFindings: SecretFinding[];
}): VerificationResult {
  return {
    score: INCONCLUSIVE_SCORE,
    verdict: "partial",
    band: "inconclusive",
    gates: [],
    signals: [],
    checks: [],
    summary: `Score: ${INCONCLUSIVE_SCORE}/100 (inconclusive). ${input.detail}.`,
    recommendations: [input.recommendation],
    evidenceHash: createHash("sha256")
      .update(
        canonicalJson({
          engine: ENGINE_VERSION,
          repoUrl: input.repoUrl,
          commit: input.commit,
          deliverableHash: input.deliverableHash,
          refusal: input.code,
          detail: input.detail,
        })
      )
      .digest("hex"),
    engineVersion: ENGINE_VERSION,
    repoUrl: input.repoUrl,
    commit: input.commit,
    metrics: input.metrics,
    deliverableHash: input.deliverableHash,
    commands: input.commands,
    secretFindings: input.secretFindings,
    refusalCode: input.code,
    inconclusiveReason: `${input.detail}; it is not scored rather than failed (${input.code})`,
    timestamp: Date.now(),
  };
}

/**
 * A native module whose build needs the network the sandbox does not have.
 *
 * A dependency with a native binding is not installed by `npm ci`: it is fetched,
 * then compiled by the step that runs without a network, where prebuild-install
 * cannot reach github.com for a prebuilt binary and node-gyp cannot fetch the
 * node headers. The suite then cannot load the module, and the tree is scored into
 * the fail band for the verifier's isolation rather than for anything the worker
 * wrote. Both facts are read from the same output: a native build tool ran, and it
 * could not resolve a host.
 */
const NATIVE_BUILD = /prebuild-install|node-gyp|gyp ERR!|node-pre-gyp|binding\.gyp/;
const NEEDS_NETWORK =
  /EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|getaddrinfo|https?:\/\/(?:github\.com|nodejs\.org|registry\.npmjs\.org)/;

function nativeModuleNeedsNetwork(
  dir: string,
  output: string
): { module: string; hosts: string[]; ownerDir: string | null } | null {
  const text = stripAnsi(output);
  // The package name comes from npm's own error line, not from a token the tree
  // could have printed: npm writes the path of the package whose script failed,
  // and that path also says which package declared the dependency. A workspace
  // package's manifest is the one that answers for it: the tree root of a
  // monorepo declares nothing, and reading it would call an optional dependency
  // required for every tree that keeps its manifests one level down.
  const failing = text.match(/npm (?:error|ERR!) path (.+?)\/node_modules\/((?:@[\w.\-]+\/)?[\w.\-]+)/);
  if (!failing) return null;
  const module = failing[2]!;
  const ownerDir = failing[1] ?? null;
  if (!isNativeModule(dir, module)) return null;
  if (!NEEDS_NETWORK.test(text)) return null;
  const hosts = [...new Set([...text.matchAll(/getaddrinfo EAI_AGAIN ([\w.\-]+)/g)].map((m) => m[1]!))];
  return { module, hosts, ownerDir };
}

/**
 * Does the installed package declare a native build in its own manifest?
 *
 * Structural evidence only - a `binding.gyp` beside the package, `gypfile: true`,
 * or a node-pre-gyp `binary` block. Text in a script is not evidence: a script
 * that prints "node-gyp ERR!" is a script that prints, and the refusal it would
 * otherwise earn is worth more to it than the fail it deserves.
 */
function isNativeModule(dir: string, name: string): boolean {
  const pkgDir = join(dir, "node_modules", name);
  if (existsSync(join(pkgDir, "binding.gyp"))) return true;
  try {
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      gypfile?: boolean;
      binary?: unknown;
    };
    return pkg.gypfile === true || (pkg.binary !== undefined && pkg.binary !== null);
  } catch {
    return false;
  }
}

/**
 * Did the tree declare this dependency optional, or does it need it?
 *
 * A dependency a workspace package made optional is optional for the tree: the
 * suite is expected to run without it, which is the whole reason the declaration
 * exists. The manifest that answers is the one of the package that declared it,
 * and npm's error line names that directory - but only as the fast route. The
 * lookup is by path as well, because the fallback has to fail toward scoring: a
 * tree whose manifests cannot be found is a tree this verifier cannot blame, and
 * a refusal a worker cannot answer is worse than a score it can.
 */
export function dependencyOptionality(
  dir: string,
  name: string,
  ownerDir: string | null,
  installCwd?: string
): "optional" | "required" | "unknown" {
  const declares = (manifestDir: string | null | undefined): "optional" | "required" | null => {
    if (!manifestDir) return null;
    const pkg = readPackageJson(manifestDir);
    if (!pkg) return null;
    if (Object.prototype.hasOwnProperty.call(pkg.dependencies ?? {}, name)) return "required";
    if (Object.prototype.hasOwnProperty.call(pkg.optionalDependencies ?? {}, name)) return "optional";
    return null;
  };
  // The owning directory npm named, then the directory the install ran in, then
  // the root: those three settle the ordinary case without walking anything.
  for (const candidate of [ownerDir, installCwd, dir]) {
    const verdict = declares(candidate);
    if (verdict) return verdict;
  }
  // A workspace package keeps its manifest one level down from the root, so the
  // answer is in the tree even when the log did not carry it.
  const found: ("optional" | "required")[] = [];
  for (const manifest of packageManifestsUnder(dir)) {
    const verdict = declares(dirname(manifest));
    if (verdict) found.push(verdict);
  }
  if (found.includes("required")) return "required";
  if (found.includes("optional")) return "optional";
  return "unknown";
}

/** package.json paths in the tree, two levels down, never inside node_modules. */
function packageManifestsUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, level: number): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((e) => e.isFile() && e.name === "package.json")) {
      out.push(join(current, "package.json"));
    }
    if (level === 0) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walk(join(current, entry.name), level - 1);
    }
  };
  walk(dir, 2);
  return out;
}

/** A plan for an ecosystem this host cannot run: named, never executed. */
/**
 * Whether a crate names any dependency at all.
 *
 * Read from the manifest rather than from cargo's output: the dependency sections
 * and the target-specific ones are the places a crate can pull another in, and a
 * `[dependencies.foo]` table counts by its header alone.
 */
function crateDeclaresDependencies(dir: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(dir, "Cargo.toml"), "utf-8");
  } catch {
    return false;
  }
  let inDeps = false;
  for (const raw of text.split("\n")) {
    const line = (raw.split("#")[0] ?? "").trim();
    if (line === "") continue;
    if (line.startsWith("[")) {
      inDeps =
        line.startsWith("[dependencies") ||
        line.startsWith("[dev-dependencies") ||
        line.startsWith("[build-dependencies") ||
        (line.startsWith("[target.") && line.includes("dependencies"));
      if (inDeps && (line.startsWith("[dependencies.") || line.startsWith("[dev-dependencies.") || line.startsWith("[build-dependencies."))) {
        return true;
      }
      continue;
    }
    if (inDeps) return true;
  }
  return false;
}

/**
 * Numeric component comparison, padded to three parts. An unreadable version on
 * either side answers "at least", because the only safe direction for a refusal is
 * to not make one.
 */
function versionAtLeast(found: string, required: string): boolean {
  const parts = (v: string) => v.split(/[.\-+]/).map((p) => /^\d+$/.test(p) ? Number(p) : NaN).filter((n) => !Number.isNaN(n));
  const f = parts(found);
  const r = parts(required);
  if (!f.length || !r.length) return true;
  for (let i = 0; i < 3; i++) {
    const a = f[i] ?? 0;
    const b = r[i] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

/**
 * The `go` directive in go.mod is a floor, not a preference: the module will not
 * build with an older toolchain than the one it names, and go's own remedy is to
 * download a newer one, which a run without network cannot do. When the host's go is
 * provably below that floor the build cannot succeed here for a reason the tree did
 * not cause, so it is refused by name instead of reported as a build failure.
 *
 * This holds in both install modes, and the reason is that nothing which could
 * satisfy the floor has the network: the fetch is the only step with it, and the
 * fetch does not run `go build`. A tree whose floor is above the host's go therefore
 * cannot build on that host in either mode, and the cause is the host's toolchain
 * rather than the tree.
 *
 * The comparison happens only when both versions are read exactly: a directive this
 * code cannot parse falls through to the build and lets the build answer. A host that
 * meets the floor is never refused, so a tree that fails on a satisfied requirement
 * still reads as an ordinary build failure.
 */
function goFloorUnmet(go: string, dir: string): Plan["toolchainTooOld"] | null {
  let manifest: string;
  try { manifest = readFileSync(join(dir, "go.mod"), "utf-8"); } catch { return null; }
  const required = manifest.split("\n").map((l) => l.trim()).find((l) => l.startsWith("go "))?.slice(3).trim();
  if (!required || !/^\d/.test(required)) return null;
  const r = spawnSync(go, ["version"], { encoding: "utf-8", timeout: 15000 });
  if (r.status !== 0 || !r.stdout) return null;
  const found = String(r.stdout).split(/\s+/).map((w) => w.startsWith("go") ? w.slice(2) : "").find((v) => /^\d/.test(v));
  if (!found) return null;
  if (versionAtLeast(found, required)) return null;
  return { manifest: "go.mod", required, found };
}

/**
 * A cargo config in the tree can name a program cargo runs during the fetch.
 *
 * The fetch is the only step with the network, and cargo reads `.cargo/config.toml`
 * (or `.cargo/config`) from the tree, so a `credential-provider` there runs a command
 * of the tree's choosing while the network is up - before anything is built, and
 * without the tree having to pass a single test. Cargo's own providers are
 * `cargo:`-prefixed, which means cargo's code rather than the tree's, so those are
 * accepted unchanged; anything else is a program the tree names.
 *
 * Only the tree's own root config is read: cargo also reads config from the working
 * directory and its ancestors, and the fetch runs with the tree as its working
 * directory, so the root files are the ones that would take effect here.
 *
 * Two other keys name a program, and neither is refused here. `build.rustc-wrapper`
 * and `target.<triple>.runner` are read by cargo during the build and the test, not
 * the fetch - and those steps run without a network namespace: every step is
 * `--unshare-all` and `--share-net` is added only for the four sites that fetch or
 * install (cargo fetch, go mod download, npm ci, pip download). So a tree's own
 * build.rs already runs there, by design, with no network to reach. The fetch is the
 * one step that has both the network and a reason to run something the tree named.
 */
function cargoConfigCommand(dir: string): Plan["fetchCommand"] | null {
  for (const name of [".cargo/config.toml", ".cargo/config"]) {
    let text: string;
    try { text = readFileSync(join(dir, name), "utf-8"); } catch { continue; }
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      if (line.slice(0, eq).trim() !== "credential-provider") continue;
      const value = line.slice(eq + 1).trim();
      // An array is a program and its arguments, so by definition not a built-in.
      if (value.startsWith("[")) return { file: name, provider: value };
      const inner = value.replace(/^["']|["']$/g, "");
      if (!inner.startsWith("cargo:")) return { file: name, provider: inner };
    }
  }
  return null;
}

function missingToolchainPlan(ecosystem: Plan["ecosystem"], tool: string, manifest: string): Plan {
  return {
    ecosystem,
    // No runner was found, so there is no family to claim. "node-tap" here was the
    // binary's word for a tree it could not classify either, and it made every such row
    // read node-tap on this side against other on the other - a disagreement about a
    // fact neither engine had. `other` is the honest value and the one the binary emits.
    family: "other",
    install: [],
    build: null,
    test: null,
    missingToolchain: { ecosystem, tool, manifest },
  };
}

/**
 * The names GNU make itself reads, in the order it reads them.
 *
 * make looks for `GNUmakefile`, then `makefile`, then `Makefile`, and builds the first
 * one it finds; the others are not read at all. Looking only for `Makefile` is not a
 * narrower rule, it is a different one: a tree that names its make file either of the
 * other two ways gets no plan at all, and silently - nothing is refused, the plan
 * simply is not detected, and the tree falls through to no ecosystem with no test
 * command. The order here is make's, so it is not ours to choose, and the three names
 * are not interchangeable: a tree with more than one is a make tree whose file is the
 * first of these that exists.
 */
const MAKE_FILES = ["GNUmakefile", "makefile", "Makefile"] as const;

function makeFileName(dir: string): string | null {
  for (const name of MAKE_FILES) {
    if (existsSync(join(dir, name))) return name;
  }
  return null;
}

/**
 * Whether a Makefile's `test` target builds a program and then runs it.
 *
 * `make test` is a shell script the project writes, and this engine does not take a
 * project's word for what its suite did. What this checks is narrow and syntactic:
 * a recipe line whose first token is a compiler and which passes `-o NAME`, and a
 * line that runs `./NAME` for a name this recipe built - on its own line, or after
 * the build on the same one.
 *
 * Two limitations, in one place, because neither of them is a boundary:
 *
 * - the TAP is not trustworthy. A compiled program can print whatever it likes,
 *   exactly as any test runner can. This stops the rule certifying a build that never
 *   happened (`echo -o calc_test` then `./calc_test` is refused); it says nothing
 *   about what the program printed.
 * - the compiler is a name, and the tree controls PATH. A Makefile with
 *   `export PATH := .:$(PATH)` and its own `cc` script satisfies this rule with no
 *   compiler at all. The sandbox is the boundary here, not this check.
 *
 * This is the same rule the Rust engine applies, deliberately: the TypeScript engine
 * is the one that ships, and a tree must not be judged differently by the two.
 */
function makefileTestRunsABuiltSuite(makefile: string): boolean {
  const COMPILERS = new Set(["cc", "gcc", "clang", "c++", "g++", "$CC", "${CC}", "$(CC)", "$CXX", "${CXX}", "$(CXX)"]);
  let inTest = false;
  const built = new Set<string>();
  for (const raw of makefile.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line.startsWith("\t")) {
      if (inTest) break;
      inTest = line.startsWith("test:");
      continue;
    }
    if (!inTest) continue;
    const recipe = line.replace(/^\t+/, "").trim();
    const tokens = recipe.split(/\s+/).filter((t) => t !== "");
    if (tokens.length > 0 && COMPILERS.has(tokens[0]!)) {
      const at = tokens.findIndex((t, i) => t === "-o" && i + 1 < tokens.length);
      if (at !== -1) {
        const name = tokens[at + 1]!;
        // `cc -o NAME ... && ./NAME`: a build and a run on one line.
        if (tokens.slice(at + 2).some((t) => t === `./${name}`)) return true;
        built.add(name);
      }
      continue;
    }
    if (recipe.startsWith("./")) {
      const name = recipe.slice(2).split(/\s+/)[0] ?? "";
      if (built.has(name)) return true;
    }
  }
  return false;
}

async function detectPlan(dir: string, files: string[], allowInstall: boolean): Promise<Plan> {
  const has = (name: string) => files.includes(name);
  const go = resolveToolFromKnownSet("go");

  if (has("go.mod")) {
    // No go on this host: refusing here is the difference between "this tree was
    // not scored" and "this tree failed", and the difference is the worker's pay.
    if (!go) return missingToolchainPlan("go", "go", "go.mod");
    // The toolchain is here but the tree's own manifest proves it is not enough, and
    // this run cannot fetch a newer one. Refused by name, with both versions, rather
    // than left to fail as a build the worker caused.
    const tooOld = goFloorUnmet(go, dir);
    if (tooOld) {
      return { ecosystem: "go", family: "go", install: [], build: null, test: null, toolchainTooOld: tooOld };
    }
    // The module cache is verifier-owned and filled before the build. Without
    // the fetch step the build ran `-mod=mod` with no network and no cache, so a
    // module with any dependency failed for a reason the worker did not cause.
    const goCache = ensureCacheDir("go");
    if (goCache.failure) return cacheUnavailablePlan("go", goCache.failure);
    const gopath = goCache.dir;
    // GOPATH and the module cache are verifier-owned and read-only during the
    // build. The build cache is not: go must write it, and a read-only GOCACHE
    // fails the build before it compiles anything, so it stays in the sandbox's
    // own ephemeral HOME.
    //
    // The toolchain itself is resolved on the host and mounted read-only, as the
    // cargo plan does. A go install is not always under a path the sandbox
    // binds: a CI runner keeps it in a tool cache under /opt, and a symlink into
    // /usr/local resolves back out of the namespace, so the command dies with
    // ENOENT before it reads the module and the build gate blames the worker for
    // the verifier's host. GOROOT is set for the same reason: go finds its
    // standard library relative to the binary, and inside the sandbox the binary
    // is at the host's path, not at a path go can derive.
    const goRoot = goRootOf(go);
    const goDirs = [...(existsSync(go) ? [dirname(go)] : []), ...(goRoot ? [goRoot] : [])];
    const goPath = existsSync(go) ? `${dirname(go)}:${SANDBOX_PATH}` : undefined;
    const env = {
      GOPATH: gopath,
      GOMODCACHE: join(gopath, "pkg", "mod"),
      // -modcacherw is a HYGIENE flag here, not a performance one, and it does not weaken a
      // boundary: the module cache lives under a root this run created for itself (see
      // COVENANT_CACHE_ROOT), so a writable module cache is scoped to a directory nothing
      // else uses. The argument for go's read-only cache - a shared cache anyone can poison -
      // stopped applying when the root stopped being shared. What it buys: go writes 0555
      // directories by default, which cannot be deleted, so a per-run root either leaves
      // undeletable litter or fails its own cleanup. Measured on go1.26.6: without the flag
      // the module and its .github directory are 0555, with it 0755.
      GOFLAGS: "-mod=mod -modcacherw",
      ...(goRoot ? { GOROOT: goRoot } : {}),
      ...(goPath ? { PATH: goPath } : {}),
    };
    return {
      ecosystem: "go",
      family: "go",
      install: allowInstall
        ? [{ cmd: go, args: ["mod", "download"], cwd: dir, binds: [gopath], roBinds: goDirs, env, network: true }]
        : [],
      build: { cmd: go, args: ["build", "./..."], cwd: dir, roBinds: [...goDirs, gopath], env },
      test: { cmd: go, args: ["test", "./...", "-count=1", "-v"], cwd: dir, roBinds: [...goDirs, gopath], env },
    };
  }

  if (has("Cargo.toml")) {
    // A tree that names a program cargo runs during the fetch is refused by name
    // before any step is planned: the fetch is the one step with the network.
    const fetchCommand = cargoConfigCommand(dir);
    if (fetchCommand) {
      return { ecosystem: "rust", family: "cargo", install: [], build: null, test: null, fetchCommand };
    }
    // The toolchain is asked for first, and the order is the point. A crate that
    // names a dependency cannot be built offline with an empty CARGO_HOME, but on a
    // host with no cargo at all that sentence is a misattribution: the tree was
    // never read. The binary asks missing_toolchain before dependencies for this
    // reason, and two engines that answer the same tree with different refusals
    // make every inconclusive row a coincidence rather than a comparison.
    // A toolchain installed under $HOME (rustup) is not on the sandbox PATH, so
    // resolve it on the host and mount its directory read-only, as for node and go.
    // cargo runs rustc from PATH, so both are the toolchain: with either one
    // absent the crate cannot be checked, whatever the tree contains.
    const cargoBin = resolveToolFromKnownSet("cargo");
    const rustc = resolveTool("rustc");
    if (!cargoBin || !rustc) return missingToolchainPlan("rust", cargoBin ? "rustc" : "cargo", "Cargo.toml");
    // A crate that names a dependency cannot be built offline with an empty
    // CARGO_HOME. That is a fact about the run, not about the tree, so it is a
    // refusal with a name rather than a build failure - read from the manifest,
    // never from cargo's stderr.
    if (!allowInstall && crateDeclaresDependencies(dir)) {
      return {
        ecosystem: "rust",
        family: "cargo",
        install: [],
        build: null,
        test: null,
        dependenciesUnavailable: {
          ecosystem: "rust",
          reason: "it declares dependencies, and this run does not fetch them, so no crate could be resolved offline",
        },
      };
    }
    // Same shape: fetch into a verifier-owned CARGO_HOME while the network is
    // reachable, then build offline against it. `cargo build --offline` with an
    // empty home cannot resolve a single crate.
    const cargoCache = ensureCacheDir("cargo");
    if (cargoCache.failure) return cacheUnavailablePlan("rust", cargoCache.failure);
    const cargoHome = cargoCache.dir;
    const env = { CARGO_HOME: cargoHome };
    // On a rustup install the `cargo` on PATH is a proxy that needs RUSTUP_HOME to
    // pick a toolchain; inside the sandbox HOME is empty, so it fails with "could
    // not choose a version of cargo to run" before it touches the crate.
    const rustupHome =
      process.env.RUSTUP_HOME ??
      (existsSync(join(process.env.HOME ?? "/root", ".rustup")) ? join(process.env.HOME ?? "/root", ".rustup") : null);
    // cargo runs `rustc` from PATH, and the toolchain's bin directory is where
    // rustup keeps it: without this, cargo exits 101 with "could not execute
    // process `rustc -vV` (never executed)".
    const cargoPath = existsSync(cargoBin) ? `${dirname(cargoBin)}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}` : undefined;
    const rustEnv = {
      ...(rustupHome ? { ...env, RUSTUP_HOME: rustupHome } : env),
      ...(cargoPath ? { PATH: cargoPath } : {}),
    };
    const toolchainDirs = [
      ...(existsSync(cargoBin) ? [dirname(cargoBin)] : []),
      ...(rustupHome ? [rustupHome] : []),
    ];
    return {
      ecosystem: "rust",
      family: "cargo",
      install: allowInstall
        ? [{ cmd: cargoBin, args: ["fetch"], cwd: dir, binds: [cargoHome], roBinds: toolchainDirs, env: rustEnv, network: true }]
        : [],
      build: { cmd: cargoBin, args: ["build", "--offline"], cwd: dir, roBinds: [...toolchainDirs, cargoHome], env: rustEnv },
      test: { cmd: cargoBin, args: ["test", "--offline"], cwd: dir, roBinds: [...toolchainDirs, cargoHome], env: rustEnv },
    };
  }

  if (has("pom.xml")) {
    if (!resolveTool("mvn")) return missingToolchainPlan("java", "mvn", "pom.xml");
    // m2 and gradle are the engine's alone: the binary has no maven or gradle plan at
    // all, so a refusal here would be a refusal the binary cannot produce and a Gradle
    // tree would read differently in the two engines. That is a capability the binary
    // lacks, not a swallow to fix in this change, and it is filed as its own item.
    const m2 = ensureCacheDir("m2").dir;
    return {
      ecosystem: "java",
      family: "maven",
      install: allowInstall
        ? [{ cmd: "mvn", args: ["-q", "-B", "-DskipTests", `-Dmaven.repo.local=${m2}`, "dependency:go-offline"], cwd: dir, binds: [m2], network: true }]
        : [],
      build: { cmd: "mvn", args: ["-q", "-o", "-DskipTests", `-Dmaven.repo.local=${m2}`, "compile"], cwd: dir, roBinds: [m2] },
      test: { cmd: "mvn", args: ["-q", "-o", `-Dmaven.repo.local=${m2}`, "test"], cwd: dir, roBinds: [m2] },
    };
  }

  if (has("build.gradle") || has("build.gradle.kts")) {
    if (!resolveTool("gradle")) return missingToolchainPlan("java", "gradle", has("build.gradle") ? "build.gradle" : "build.gradle.kts");
    const gradleHome = ensureCacheDir("gradle").dir;
    const env = { GRADLE_USER_HOME: gradleHome };
    return {
      ecosystem: "java",
      family: "gradle",
      install: allowInstall
        ? [{ cmd: "gradle", args: ["--no-daemon", "-q", "dependencies"], cwd: dir, binds: [gradleHome], env, network: true }]
        : [],
      build: { cmd: "gradle", args: ["--offline", "--no-daemon", "-q", "compileJava"], cwd: dir, roBinds: [gradleHome], env },
      test: { cmd: "gradle", args: ["--offline", "--no-daemon", "-q", "test"], cwd: dir, roBinds: [gradleHome], env },
    };
  }

  if (has("package.json")) {
    const nodePlanResult = nodePlan(dir, files, allowInstall);
    // npm is the tool every node plan runs; node itself is the engine's own
    // interpreter, so it is on the host by definition. A node plan that needs npm
    // on a host without it is the same host condition as go on a host without go.
    const needsNpm =
      nodePlanResult.install.length > 0 ||
      [nodePlanResult.build, nodePlanResult.test].some((c) => c?.cmd === "npm");
    if (needsNpm && !resolveTool("npm")) return missingToolchainPlan("node", "npm", "package.json");
    return nodePlanResult;
  }

  if (has("pyproject.toml") || has("setup.py") || has("setup.cfg") || files.some((f) => f.endsWith(".py"))) {
    return await pythonPlan(dir, allowInstall);
  }

  const makeFile = makeFileName(dir);
  if (makeFile) {
    const makefile = readText(join(dir, makeFile)) ?? "";
    if (/^test:/m.test(makefile)) {
      if (!resolveTool("make")) return missingToolchainPlan("make", "make", makeFile);
      return {
        ecosystem: "make",
        makeFile,
        // A make plan runs the project's own recipe: it has no runner family of its own.
        family: "other",
        install: [],
        build: /^build:/m.test(makefile) ? { cmd: "make", args: ["build"], cwd: dir } : null,
        test: { cmd: "make", args: ["test"], cwd: dir },
      };
    }
  }

  // No plan at all: no ecosystem, no runner, and therefore no family. The fallback used
  // to say node-tap, which is a claim about a runner this tree does not have.
  return { ecosystem: "none", family: "other", install: [], build: null, test: null };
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
          // Fetch with the network and with lifecycle scripts off, then run the
          // scripts in the namespace that has no network. A postinstall cannot
          // reach the host or the internet, and it still runs.
          lockfile
            ? { cmd: "npm", args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: dir, network: true }
            : { cmd: "npm", args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: dir, network: true },
          // Optional: a project whose lifecycle scripts need the network cannot
          // run them here, and that must not read as the worker's fault. The
          // dependencies are already installed; build and test decide the score.
          { cmd: "npm", args: ["rebuild", "--offline", "--no-audit", "--no-fund"], cwd: dir, optional: true },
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
        testScript: subPkg?.scripts?.test ?? "",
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

  const workspaceSuites = resolveWorkspaceChain(testScript ? (root?.scripts?.test ?? "") : "", dir, files);
  const resolved = resolveOneHop(
    (root?.scripts ?? undefined) as Record<string, string> | undefined,
    root?.scripts?.test
  );
  return {
    ecosystem: "node",
    family: nodeFamily(resolved.script ?? root?.scripts?.test ?? ""),
    testScript: resolved.script ?? root?.scripts?.test ?? "",
    ...(workspaceSuites ? { workspaceSuites } : {}),
    ...(resolved.refusal ? { testRefusal: resolved.refusal } : {}),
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

/**
 * A root test script that runs its workspaces one by one, resolved into the suites it
 * names. `undefined` means the script is not a pure workspace chain and the caller keeps
 * its single-command behaviour: a mixed script is not half-resolved.
 */
function resolveWorkspaceChain(
  script: string,
  dir: string,
  files: string[]
): { name: string; dir: string; script: string }[] | undefined {
  const raw = script.trim();
  if (!raw.includes("--workspace") && !/\s-w\s/.test(raw)) return undefined;
  const parts = raw.split(/&&|\|\||;/).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  const manifests = files
    .filter((f) => f.endsWith("package.json") && f.split("/").length <= 3 && !f.startsWith("node_modules/"))
    .map((f) => ({ rel: f, pkg: readPackageJson(join(dir, f)) }));
  const out: { name: string; dir: string; script: string }[] = [];
  for (const part of parts) {
    const m = part.match(/^npm\s+(?:run\s+)?([A-Za-z0-9:_.-]+)\s+(?:--workspace[=\s]+|-w\s+)(\S+)$/);
    if (!m) return undefined;
    const [, scriptName, workspaceName] = m as unknown as [string, string, string];
    const found = manifests.find((entry) => (entry.pkg as { name?: string } | null)?.name === workspaceName);
    if (!found) return undefined;
    const body = found.pkg?.scripts?.[scriptName];
    if (typeof body !== "string" || body.trim() === "") return undefined;
    const trimmed = body.trim();
    // One hop, the same rule as the single-script resolver: a workspace script that
    // names another script is refused rather than chased, and the refusal is per
    // workspace so the others in the chain still count.
    if (/^npm\s+(run\s+)?/.test(trimmed)) {
      out.push({ name: workspaceName, dir: dirname(found.rel), script: `refused:${trimmed}` });
      continue;
    }
    out.push({ name: workspaceName, dir: dirname(found.rel), script: trimmed });
  }
  if (!out.some((suite) => !suite.script.startsWith("refused:"))) return undefined;
  return out;
}

/** Which runner the declared test script drives, so its output can be read. */
function nodeFamily(script: string): TestFamily {
  if (/node\s+--test|--test\b/.test(script)) return "node-tap";
  if (/mocha/.test(script)) return "mocha";
  if (/\bjest\b/.test(script)) return "jest";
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
const BARE_PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

function pythonTestDeps(dir: string): { names: string[]; rejected: string | null } {
  const toml = readText(join(dir, "pyproject.toml")) ?? "";
  const found = new Set<string>();
  let rejected: string | null = null;
  let section = "";
  let collecting = false;
  let collectingKey = "";

  const take = (line: string) => {
    for (const match of line.matchAll(/["']([^"']+)["']/g)) {
      const raw = match[1].trim();
      // Only a bare package name may reach pip. A path ("./payload"), a wheel,
      // a VCS URL or a direct URL reference can run the deliverable's own build
      // backend, which is how a setup.py escaped the sandbox before.
      const name = raw.split(/[\s<>=!;[\]]/)[0];
      if (!name) continue;
      if (!BARE_PACKAGE.test(name)) {
        rejected = rejected ?? raw;
        continue;
      }
      found.add(name);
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
  return { names: [...found], rejected };
}

/**
 * The build requirements a tree declares for itself: `[build-system] requires`.
 *
 * The tree is installed into its own environment before its suite runs, because a
 * suite that reads its own package metadata - `importlib.metadata.version`, a
 * `__version__` from the distribution - fails collection when the distribution was
 * never installed, and a collection error reads as a tree with no tests. Installing
 * it with `--no-build-isolation` keeps the build backend off the network, and that
 * only works if the backend the tree names is already in its environment: so the
 * names it declares are fetched into the wheelhouse and installed before the tree is.
 *
 * The same guard as the test dependencies applies, for the same reason: a path, a
 * wheel, a VCS URL or a direct reference in this list would run the tree's own code
 * on the way to building it, which is the escape the bare-name rule exists to stop.
 */
function pythonBuildRequires(dir: string): { names: string[]; rejected: string | null } {
  const toml = readText(join(dir, "pyproject.toml")) ?? "";
  const found = new Set<string>();
  let rejected: string | null = null;
  let inSection = false;
  let collecting = false;

  const take = (line: string) => {
    for (const match of line.matchAll(/["']([^"']+)["']/g)) {
      const raw = match[1].trim();
      const name = raw.split(/[\s<>=!;[\]]/)[0];
      if (!name) continue;
      if (!BARE_PACKAGE.test(name)) {
        rejected = rejected ?? raw;
        continue;
      }
      found.add(name);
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
      inSection = sec[1] === "build-system";
      continue;
    }
    if (!inSection) continue;
    const kv = line.match(/^requires\s*=\s*\[(.*)$/);
    if (!kv) continue;
    take(kv[1]);
    if (!kv[1].includes("]")) collecting = true;
  }
  return { names: [...found], rejected };
}

/**
 * The prefix of the interpreter a virtualenv was built from, or null.
 *
 * Read from the venv itself, never guessed from PATH: pyvenv.cfg records the
 * directory the interpreter lived in, and bin/python points at it. Either answer
 * is exact, and an exact answer is the whole point - the caller mounts it.
 */
function pythonPrefixOf(venv: string): string | null {
  const candidates: string[] = [];
  try {
    const cfg = readFileSync(join(venv, "pyvenv.cfg"), "utf8");
    const home = /^home\s*=\s*(.+)$/m.exec(cfg)?.[1]?.trim();
    if (home) candidates.push(dirname(home));
  } catch {
    /* no pyvenv.cfg: fall through to the symlink */
  }
  try {
    candidates.push(dirname(dirname(realpathSync(join(venv, "bin", "python")))));
  } catch {
    /* nothing to resolve */
  }
  for (const candidate of candidates) {
    if (candidate && candidate !== "/" && candidate !== "." && existsSync(candidate)) return candidate;
  }
  return null;
}

async function pythonPlan(dir: string, allowInstall: boolean): Promise<Plan> {
  // The plan builds its venv with python3 and runs the suite with the venv's
  // interpreter. No python3 on the host is a host condition: nothing can be built
  // or run, and a fail band for that is the verifier's fault, not the worker's.
  if (!resolveTool("python3")) {
    const manifest = ["pyproject.toml", "setup.py", "setup.cfg"].find((f) => existsSync(join(dir, f))) ?? "its .py sources";
    return missingToolchainPlan("python", "python3", manifest);
  }
  // The virtualenv holds only third-party tooling (pytest) and lives outside the
  // tree: inside it, a deliverable could ship .covenant/venv/bin/python and every
  // "pytest" run would be its own interpreter. The deliverable's package is never
  // installed either, so no build backend of theirs runs.
  // Per run, not per tree. A venv keyed by the tree is found again by the next run,
  // so the same tree proves different things depending on what a previous run left
  // in the temp directory: with one cached the build runs, without it the
  // interpreter is missing and the build fails. Two runs of one tree must not be
  // able to share an environment, and a score must not depend on a cache nobody
  // knows exists.
  const venv = join(tmpdir(), `covenant-venv-${randomBytes(12).toString("hex")}`);
  if (allowInstall) {
    // Removed when this process exits, so a scoring run leaves nothing behind for
    // the next one to inherit. Best effort: a leaked temp venv is not a failure.
    process.once("exit", () => {
      try {
        rmSync(venv, { recursive: true, force: true });
      } catch {
        /* nothing to clean */
      }
    });
  }
  // Created on the host, then bound into both namespaces: a virtualenv inside the
  // tree could be shipped by the deliverable, and one inside the namespace's
  // tmpfs would not survive the install step.
  // A virtualenv this host cannot make is a capability gap, and it used to be
  // swallowed here: the catch said "the install step will report it", so the tree
  // was told its dependency install failed when the truth was that nothing could be
  // installed for it at all. The plan installs pytest into this venv for every
  // python tree, so it is not only a tree's dependencies that need it.
  let venvFailure: string | null = null;
  if (allowInstall && !existsSync(join(venv, "bin", "python"))) {
    try {
      mkdirSync(venv, { recursive: true });
      await runCommand("python3", ["-m", "venv", venv], { timeoutMs: 120_000 });
    } catch (e) {
      venvFailure = `a python virtualenv could not be created on this host (python3 -m venv ${venv}: ${String((e as Error)?.message ?? e).split("\n")[0].slice(0, 120)}), so nothing could be installed for it here, including the pytest this verifier runs the suite with`;
    }
    if (!venvFailure && !existsSync(join(venv, "bin", "python"))) {
      venvFailure = `a python virtualenv could not be created on this host (python3 -m venv ${venv} produced no interpreter), so nothing could be installed for it here, including the pytest this verifier runs the suite with`;
    }
  }
  const python = join(venv, "bin", "python");
  // The interpreter the venv was built from is not always under a path the sandbox
  // binds: a CI runner keeps python in a tool cache under /opt, and a conda or
  // pyenv install lives under /opt or /home. The venv is mounted and the
  // interpreter it points at is not, so pip dies before it fetches a wheel and a
  // deliverable is failed for where the verifier's host put its own python.
  //
  // This is the third appearance of one defect class in this file - the missing
  // toolchain, the native build that needs the network, and now the interpreter
  // prefix - so it is worth naming for whoever adds the next ecosystem: every
  // toolchain a plan mounts has to have its real prefix mounted with it. The
  // prefix is read from the venv and bound exactly. It is never widened to a
  // parent: binding /opt would hand a scored tree read access to every other
  // toolchain on the host, and binding /home would hand it a home directory.
  const pythonPrefix = pythonPrefixOf(venv);
  // A prefix the sandbox already mounts is not mounted again: two bind rules for
  // one path is how a read-write venv silently becomes read-only.
  const ALREADY_MOUNTED = new Set(["/usr", "/usr/local", "/bin", "/sbin", "/lib", "/lib64"]);
  const pythonPrefixBinds =
    pythonPrefix && !ALREADY_MOUNTED.has(pythonPrefix) ? [pythonPrefix] : [];
  // pytest, plus whatever the project declares as its own test dependencies.
  // Nothing of the deliverable's is installed: its build backend would run
  // outside the sandbox, so the tree is imported from src/ instead.
  const declared = pythonTestDeps(dir);
  // With installation off and no venv, the runner the suite needs is not on this host and
  // this run was told not to fetch it. Pointing build and test at a venv that was never made
  // manufactures a failure - the tree is failed for a choice the verifier made - so it is
  // refused by name instead, the same sentence the binary files.
  if (!allowInstall && !declared.rejected && !venvFailure && !existsSync(join(venv, "bin", "python"))) {
    venvFailure = `installation is off for this run and no python environment exists at ${venv}, so the pytest this verifier runs the suite with is not on this host; the suite could not be given its runner here`;
  }
  const deps = ["pytest", ...declared.names];
  // What the tree needs to be built at all. setuptools and wheel are the floor: a
  // project with a setup.py, or a pyproject that omits [build-system], has no other
  // way to be built. Whatever the tree declares is added to that, and all of it is
  // fetched into the wheelhouse so the tree's own install can run with the network
  // closed.
  const buildDeclared = pythonBuildRequires(dir);
  const buildDeps = ["setuptools", "wheel", ...buildDeclared.names];
  // Wheels are fetched where the network is, then installed where it is not: the
  // second step is the one that can run a package's build backend.
  // One wheelhouse per tree, not one per host.
  //
  // The download writes wheels straight into this directory and the install step then
  // installs from it with the network closed, so two trees scoring at the same time in one
  // wheelhouse is a race we never had to survive: a half-written .whl would fail the second
  // tree's install and be attributed to that tree. The cache that is worth sharing is pip's
  // own (PIP_CACHE_DIR), which stays shared; the download destination is not.
  const wheelCache = ensureCacheDir(join("wheels", createHash("sha1").update(dir).digest("hex").slice(0, 12)));
  if (wheelCache.failure) return cacheUnavailablePlan("python", wheelCache.failure);
  const wheelhouse = wheelCache.dir;
  const install: Command[] = allowInstall
    ? [
        // Two steps, and the split is the point: the download has the network, and the
        // install does not. (See "What the sandbox exposes" in conformance/README.md for
        // what a process with that network can actually reach, and why the one window
        // that runs a dependency's metadata hook is acceptable: nothing of the
        // operator's is inside the namespace, so the only content it could send is the
        // tree's own.) The install is the step that runs a package's PEP 517 build
        // backend - the tree's own Python, from pyproject.toml or setup.py - so the
        // backend runs with the network namespace unshared. The one caveat, recorded
        // rather than implied: `pip download` prepares metadata for an sdist, which can
        // execute the backend's metadata hook while the network is up.
        {
          cmd: join(venv, "bin", "pip"),
          args: ["download", "-q", "-d", wheelhouse, ...new Set([...deps, ...buildDeps])],
          cwd: dir,
          binds: [wheelhouse],
          roBinds: [venv, ...pythonPrefixBinds],
          network: true,
        },
        {
          cmd: join(venv, "bin", "pip"),
          args: ["install", "-q", "--no-index", "--find-links", wheelhouse, ...new Set([...deps, ...buildDeps])],
          cwd: dir,
          binds: [venv],
          roBinds: [wheelhouse, ...pythonPrefixBinds],
        },
        // The tree itself, into the environment its suite runs in. Until this step
        // existed, only the dependency set was installed and the tree never was: a
        // suite that asks the distribution for its own version then fails collection,
        // and a collection error was counted as a suite that executed nothing - so a
        // real project with a real suite read as a tree with no tests. Measured on
        // pallets/click at its pinned commit: collection died on
        // `importlib.metadata.PackageNotFoundError: No package metadata was found for
        // click` before this step, and the same bootstrap ran 2434 tests after it.
        //
        // The flags each do one job. --no-index --find-links keeps the network closed
        // exactly as the dependency step does, so this adds no new network posture.
        // --no-build-isolation means the backend comes from the environment built
        // above rather than from the index, which is what makes a closed network
        // workable and stops a tree pulling anything during its own build.
        // --no-deps because the dependencies are already installed and re-resolving
        // would let pip move them under the run. Non-editable because editable is a
        // developer convenience that depends on the backend supporting it, and the
        // verifier is not a developer: it wants the metadata, produced the standard
        // way.
        {
          cmd: join(venv, "bin", "pip"),
          args: [
            "install",
            "-q",
            "--no-index",
            "--find-links",
            wheelhouse,
            "--no-build-isolation",
            "--no-deps",
            ".",
          ],
          cwd: dir,
          binds: [venv],
          roBinds: [wheelhouse, ...pythonPrefixBinds],
        },
      ]
    : [];

  return {
    ecosystem: "python",
    family: "pytest",
    ...(declared.rejected ? { rejectedSpec: declared.rejected } : {}),
    ...(buildDeclared.rejected && !declared.rejected
      ? { rejectedSpec: `[build-system] requires "${buildDeclared.rejected}"` }
      : {}),
    // A virtualenv this host could not make is a fact about the run, not about the
    // tree: the plan installs pytest into it for every python tree, so nothing can be
    // installed here at all. Named as a refusal rather than left for the install step
    // to report as "dependency install failed", which blames the tree.
    ...(venvFailure ? { dependenciesUnavailable: { ecosystem: "python", reason: venvFailure } } : {}),
    install,
    build: {
      cmd: python,
      args: ["-m", "compileall", "-q", "-x", "(^|/)(\\.covenant|node_modules|\\.git)/", "."],
      cwd: dir,
      binds: [venv],
      roBinds: pythonPrefixBinds,
    },
    test: {
      cmd: python,
      args: ["-c", PYTEST_BOOTSTRAP],
      cwd: dir,
      binds: [venv],
      roBinds: pythonPrefixBinds,
    },
  };
}

interface PackageJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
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
  const home = process.env.HOME ?? "/root";
  const extra = [
    "/usr/local/go/bin",
    "/usr/lib/go/bin",
    join(home, "go/bin"),
    join(home, ".cargo/bin"),
    join(home, ".local/bin"),
    "/usr/local/bin",
  ];
  for (const dir of [...SANDBOX_PATH.split(":"), ...extra]) {
    const candidate = join(dir, name);
    try {
      if (existsSync(candidate)) return candidate;
    } catch { /* keep looking */ }
  }
  return name;
}

/**
 * The toolchain binary a plan will run, or null when this host does not have it.
 *
 * `whichBinary` answers with the bare name when it found nothing, which is right
 * for building a command and wrong for asking whether the command can run at all.
 * The host's own PATH is consulted last, because a toolchain installed somewhere
 * the sandbox PATH does not carry is still a toolchain this host can run.
 */
/**
 * The known locations a toolchain may live in, in the order they are tried.
 *
 * The verifier resolves its toolchain deterministically from this set and never from
 * PATH. A verifier that takes its compiler from the environment gives a different
 * verdict for the same tree on different machines, which is the opposite of what a
 * verdict is for: on one runner this corpus job had go 1.22.12 on PATH and the Rust
 * job had go 1.21.13, same commit, same cases, and the numbers moved with the job.
 *
 * The list is the sandbox's own PATH first, because that is the set of directories a
 * step inside the sandbox can see, then the install locations a toolchain is put in
 * when it is not in a system directory. Both engines walk this one list in this one
 * order, so a row cannot be comparing two different compilers.
 */
function knownToolDirs(): string[] {
  const home = process.env.HOME ?? "/root";
  return [
    ...SANDBOX_PATH.split(":"),
    "/usr/local/go/bin",
    "/usr/lib/go/bin",
    join(home, "go/bin"),
    join(home, ".cargo/bin"),
    join(home, ".local/bin"),
    "/usr/local/bin",
    "/usr/local/cargo/bin",
  ];
}

/** The toolchain from the known set, or null when this host has none there. */
function resolveToolFromKnownSet(name: string): string | null {
  for (const dir of knownToolDirs()) {
    const candidate = join(dir, name);
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function resolveTool(name: string): string | null {
  const bin = whichBinary(name);
  if (existsSync(bin)) return bin;
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/**
 * The GOROOT of a go binary found on the host, or null when it will not say.
 *
 * `go env GOROOT` is asked rather than guessed from the binary's path: a
 * distribution install, a tool-cache install and a wrapper all answer correctly,
 * and dirname(dirname(bin)) does not.
 */
function goRootOf(bin: string): string | null {
  if (!existsSync(bin)) return null;
  try {
    const r = spawnSync(bin, ["env", "GOROOT"], { encoding: "utf-8", timeout: 15000 });
    const root = (r.stdout ?? "").trim();
    return r.status === 0 && root ? root : null;
  } catch {
    return null;
  }
}

/**
 * Everything the deliverable's code touches runs through lib/sandbox.ts: an empty
 * environment (no key), no network, a hard wall-clock timeout, and only the cloned
 * tree writable.
 */
async function runInSandbox(
  command: Command,
  timeoutMs: number,
  evidence = false
): Promise<ReturnType<typeof runIsolatedAsync> extends Promise<infer R> ? R : never> {
  // The node that runs the verifier is not always under /usr (a CI runner
  // installs it under /opt, nvm keeps it under $HOME), and the sandbox binds
  // only system paths. Without this, a command invoked by absolute node path
  // fails with ENOENT inside the namespace while the same command works outside.
  const nodeDir = dirname(whichBinary("node") ?? process.execPath);
  return runIsolatedAsync(command.cmd, command.args, {
    cwd: command.cwd,
    timeoutMs,
    ...(command.binds ? { extraBinds: command.binds } : {}),
    extraRoBinds: [nodeDir, ...(command.roBinds ?? [])],
    ...(command.env ? { env: command.env } : {}),
    // The suite gate's command carries the verifier's reporter, which writes to a
    // pipe the runner opens. A mutation run reuses that command, so it needs the
    // pipe too or the reporter has nowhere to write.
    ...(evidence ? { evidence: true } : {}),
  });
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
async function runWithNetwork(command: Command, timeoutMs: number): Promise<RunResult> {
  const home = mkdtempSync(join(tmpdir(), "covenant-install-home-"));
  try {
    const env = networkEnv(home);
    return await new Promise<RunResult>((resolve) => {
      const child = spawn(command.cmd, command.args, { cwd: command.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }, timeoutMs);
      child.stdout?.on("data", (c: Buffer) => { stdout += c.toString(); });
      child.stderr?.on("data", (c: Buffer) => { stderr += c.toString(); });
      child.on("close", (code: number | null) => {
        clearTimeout(timer);
        resolve({ ok: code === 0 && !timedOut, exitCode: code, timedOut, stdout, stderr });
      });
    });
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
    npm_config_cache: join(cacheRoot(), "npm"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    npm_config_yes: "true",
    PIP_CACHE_DIR: join(cacheRoot(), "pip"),
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    GOFLAGS: "-mod=mod -modcacherw",
    GOPATH: join(cacheRoot(), "go"),
    GOCACHE: join(cacheRoot(), "go-build"),
  };
}

/**
 * Hosts an install script tried to reach, read out of the failure it produced.
 * Only called when a lifecycle script already failed, so a hit here is an attempt,
 * not a resolution.
 */
function detectAttemptedEgress(output: string): Array<{ host: string; evidence: string }> {
  const found = new Map<string, string>();
  const patterns: Array<[RegExp, number]> = [
    [/Could not resolve host:?\s*([A-Za-z0-9._-]+)/g, 1],
    [/getaddrinfo\s+E(?:AI_AGAIN|NOTFOUND)\s+([A-Za-z0-9._-]+)/g, 1],
    [/connect\s+ECONNREFUSED\s+([A-Za-z0-9._-]+)/g, 1],
    [/ENOTFOUND\s+([A-Za-z0-9._-]+)/g, 1],
    [/https?:\/\/([A-Za-z0-9._-]+)/g, 1],
  ];
  for (const [pattern, group] of patterns) {
    for (const match of output.matchAll(pattern)) {
      const host = match[group];
      if (!host || /^(?:localhost|127\.0\.0\.1|registry\.npmjs\.org)$/.test(host)) continue;
      const line = output.split("\n").find((l) => l.includes(host)) ?? "";
      if (!found.has(host)) found.set(host, line.trim().slice(0, 160));
    }
  }
  return [...found.entries()].map(([host, evidence]) => ({ host, evidence }));
}

/**
 * A verifier-owned cache directory for an ecosystem's dependency fetch. Created
 * before it is bound: bwrap refuses to mount a path that does not exist.
 */
function ensureCacheDir(name: string): { dir: string; failure: string | null } {
  const dir = join(cacheRoot(), name);
  try {
    mkdirSync(dir, { recursive: true });
    return { dir, failure: null };
  } catch (e) {
    // A cache this host cannot make is a fact about the host, not about the tree:
    // without it the install has nowhere to fetch into and the build that follows fails
    // with a message about the crate, the module or the dependency. The binary names
    // this refusal at 4534284 and the engine swallowed it here.
    const said = String((e as Error)?.message ?? e).split("\n")[0].slice(0, 120);
    return {
      dir,
      failure: `the ${name} cache at ${dir} could not be created on this host (${said}), so a dependency could not be fetched for it here`,
    };
  }
}

/** A plan that cannot be attempted because this host could not prepare its cache. */
function cacheUnavailablePlan(ecosystem: Plan["ecosystem"], reason: string): Plan {
  return {
    ecosystem,
    // Same rule: this plan runs no runner, so it claims no family.
    family: "other",
    install: [],
    build: null,
    test: null,
    dependenciesUnavailable: { ecosystem, reason },
  };
}

/**
 * A runner dependency that points at the tree itself. There is no legitimate use
 * for that in a deliverable being scored: it exists to make the runner say what
 * the tree wants it to say.
 */
function vendoredRunnerSpec(dir: string): { name: string; spec: string } | null {
  try {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) return null;
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const all = { ...(parsed.dependencies ?? {}), ...(parsed.devDependencies ?? {}) };
    for (const name of ["vitest", "jest", "mocha"]) {
      const spec = all[name];
      if (spec && /^(?:file:|link:|portal:|git\+|git:|github:|https?:|\.{1,2}\/|\/)/.test(spec.trim())) {
        return { name, spec };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Directories a deliverable may not ship. Asked of git when the tree is a
 * repository (so an untracked node_modules from our own install is fine), and of
 * the filesystem otherwise.
 */
const FORBIDDEN_DIRS = ["node_modules", "dist", "build", ".covenant", "venv", ".venv"];
/**
 * The paths a commit contains, relative to the subtree that will be scored.
 *
 * `git ls-tree -r <commit>:<path>` is the only source that can tell a committed
 * dist from one a build produced: it reads the commit, not the working
 * directory, so it does not care what has been built since. This runs in the
 * clone, before anything is built and before the subtree is materialised.
 */
export function committedPathsAt(repoDir: string, commit: string, path?: string): string[] {
  const cleaned = (path ?? "").trim();
  const spec = !cleaned || cleaned === "/" || cleaned === "." ? commit : `${commit}:${cleaned}`;
  const prefix = !cleaned || cleaned === "/" || cleaned === "." ? "" : `${cleaned.replace(/\/$/, "")}/`;
  const run = spawnSync("git", ["-C", repoDir, "ls-tree", "-r", "--name-only", spec], {
    encoding: "utf-8",
    timeout: 30_000,
  });
  if (run.status !== 0) {
    throw new Error(
      `could not read the committed tree at ${spec}: ${typeof run.stderr === "string" ? run.stderr.trim() : "git ls-tree failed"}`
    );
  }
  return (typeof run.stdout === "string" ? run.stdout : "")
    .split("\n")
    .filter(Boolean)
    .map((entry) => (prefix && entry.startsWith(prefix) ? entry.slice(prefix.length) : entry));
}

async function committedVendoredDirs(dir: string): Promise<string[]> {
  // `git ls-files` answers for the repository that encloses the directory, not
  // for the directory. A tree that is not itself a repository root — an unpacked
  // archive inside someone's checkout — would come back with no tracked files,
  // and a committed node_modules in it would be invisible. Only trust ls-files
  // when this directory is the root git is reporting for.
  try {
    const root = await runCommand("git", ["-C", dir, "rev-parse", "--show-toplevel"], { timeoutMs: 10_000 });
    const top = root.stdout.trim();
    if (root.status === 0 && top && resolve(top) === resolve(dir)) {
      const run = await runCommand("git", ["-C", dir, "ls-files"], { timeoutMs: 10_000 });
      if (run.status === 0) {
        const tracked = run.stdout.split("\n");
        return FORBIDDEN_DIRS.filter((d) => tracked.some((f) => f.startsWith(`${d}/`) || f === d));
      }
    }
  } catch {
    // not a repository
  }
  return FORBIDDEN_DIRS.filter((d) => existsSync(join(dir, d)));
}

/** The scripts.test a package declares, or null when it declares none. */
/**
 * One hop of script resolution: `npm run test:unit` names a script, and that script's
 * command is what runs - so the verifier supplies its reporter for the real runner
 * instead of running npm blind. Resolution is exactly one hop. A second hop, a script
 * that assembles other commands, and a name package.json does not have are each
 * refused with what could not be resolved.
 */
function resolveOneHop(
  scripts: Record<string, string> | undefined,
  script: string | undefined
): { script?: string; refusal?: string } {
  const raw = (script ?? "").trim();
  if (!raw.startsWith("npm run ")) return { script: raw };
  const name = raw.slice("npm run ".length).trim().split(/\s+/)[0] ?? "";
  if (!name || name === "test") return { script: raw };
  const body = scripts?.[name];
  if (typeof body !== "string") {
    return { refusal: `the test script runs \`npm run ${name}\`, and package.json has no script named ${name}` };
  }
  const trimmed = body.trim();
  if (trimmed.startsWith("npm run ")) {
    const other = trimmed.slice("npm run ".length).trim().split(/\s+/)[0] ?? "";
    return {
      refusal: `the test script runs \`npm run ${name}\`, which runs \`npm run ${other}\`: two hops of script resolution, and this verifier follows one`,
    };
  }
  if (trimmed.includes("&&") || trimmed.includes(";")) {
    return {
      refusal: `the test script runs \`npm run ${name}\`, whose body assembles other commands (\`${trimmed}\`), and this verifier does not follow a chain`,
    };
  }
  return { script: trimmed };
}

function declaredTestScript(dir: string): string | null {
  try {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) return null;
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, string> };
    const script = parsed.scripts?.test?.trim();
    return script && script.length > 0 ? script : null;
  } catch {
    return null;
  }
}

/**
 * Commands whose output is a runner's own summary. Anything else is a script
 * that can print whatever it likes.
 */
/**
 * Runtimes and their flags are not the runner.
 *
 * `node --import tsx --test test/*.ts` and `tsx --test` both run Node's own test
 * runner and emit TAP; only the loader differs. Requiring the runner as the very
 * first token refused those projects for a reason that had nothing to do with
 * their suite. The flags are stripped here so the runner behind them is what is
 * judged - and nothing else is: the accepted forms are still only the ones whose
 * output the engine parses.
 */
const RUNTIME_TOKENS = new Set(["node", "npx", "tsx", "ts-node", "cross-env", "env"]);
/** Flags that take a separate value, so the value is not read as the runner. */
const FLAGS_WITH_VALUE =
  /^(?:--import|--loader|--experimental-loader|--require|--conditions|--max-old-space-size|--inspect|--inspect-brk|--env-file|-r|-i|-C|--config|--cwd)$/;

function runnerTokens(command: string): string[] {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (RUNTIME_TOKENS.has(t)) {
      i++;
      continue;
    }
    if (t === "--test" || t === "--test-only" || t.startsWith("--test-reporter")) return tokens.slice(i);
    if (t.startsWith("-")) {
      i += FLAGS_WITH_VALUE.test(t) ? 2 : 1;
      continue;
    }
    return tokens.slice(i);
  }
  return [];
}

/**
 * Split `node --import tsx --test test/*.ts` into the flags the runner needs and
 * the files it was pointed at. The verifier runs the command itself, so it has to
 * keep the loader (a TypeScript suite does not run without it) and the globs, and
 * add only its own reporter.
 */
export function parseNodeTestCommand(command: string): { flags: string[]; globs: string[] } {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  const flags: string[] = [];
  const globs: string[] = [];
  let sawTest = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!sawTest) {
      if (t === "--test") { sawTest = true; continue; }
      if (RUNTIME_TOKENS.has(t)) {
        // `tsx` runs node with the tsx loader; `node` is the runtime itself.
        if (t === "tsx" || t === "ts-node") flags.push("--import", t);
        continue;
      }
      if (t.startsWith("--test-reporter")) { if (!t.includes("=")) i++; continue; }
      if (t.startsWith("-")) {
        flags.push(t);
        if (FLAGS_WITH_VALUE.test(t)) flags.push(tokens[++i] ?? "");
        continue;
      }
      continue;
    }
    if (t.startsWith("--test-reporter")) { if (!t.includes("=")) i++; continue; }
    // After `--test`, a flag is still the runner's flag, not a file. Dropping it
    // silently changed how the project's own suite ran (`--test-force-exit` is
    // what stops a server test holding the process open).
    if (t.startsWith("-")) {
      flags.push(t);
      if (FLAGS_WITH_VALUE.test(t)) flags.push(tokens[++i] ?? "");
      continue;
    }
    globs.push(t);
  }
  return { flags, globs };
}

/**
 * Node receives its file arguments from a shell in the project's own script, so
 * `test/*.ts` arrives already expanded there. The verifier spawns without a shell,
 * so it has to expand the pattern itself or the runner is handed a literal string,
 * finds no files, and exits 0 having run nothing.
 */
function expandTestGlobs(cwd: string, patterns: string[]): string[] {
  const files = walkAll(cwd);
  const out: string[] = [];
  for (const pattern of patterns) {
    if (!pattern.includes("*")) {
      if (files.includes(pattern.replace(/^\.\//, ""))) out.push(pattern);
      continue;
    }
    const rx = new RegExp(
      "^" +
        pattern
          .replace(/^\.\//, "")
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*\*\//g, "(?:.*/)?")
          .replace(/\*\*/g, ".*")
          .replace(/\*/g, "[^/]*")
          .replace(/\?/g, "[^/]") +
        "$"
    );
    for (const f of files) if (rx.test(f)) out.push(f);
  }
  return out;
}

const RUNNER_TOKENS =
  /^(?:--test\b|vitest\b|jest\b|mocha\b|pytest\b|py\.test\b|go\s+test\b|cargo\s+test\b|npm\s+run\s+test\b|npx\s+(?:vitest|jest|mocha)\b)/;

/**
 * The runner has to be the command, not a word anywhere in the script: the
 * reviewer's `vitest run; node -e "console.log('Tests 500 passed')"` starts with
 * vitest and then prints a summary it did not earn.
 */
const TEST_FILE = /(?:^|\/)[^/]*\.(?:test|spec)\.[cm]?[jt]sx?$/;

/**
 * One command in a script: either a recognised runner, or a runtime pointed
 * straight at test files (`tsx test/a.test.ts`), which is how a project runs a
 * suite it has not put behind a runner of its own.
 */
function segmentRunsTests(segment: string): boolean {
  if (RUNNER_TOKENS.test(runnerTokens(segment).join(" "))) return true;
  const tokens = segment.split(/\s+/).filter(Boolean);
  const [first] = tokens;
  if (!first || !RUNTIME_TOKENS.has(first)) return false;
  const files = tokens.slice(1).filter((t) => !t.startsWith("-"));
  return files.length > 0 && files.every((f) => TEST_FILE.test(f));
}

/**
 * The runner has to be the command, not a word anywhere in the script: the
 * reviewer's `vitest run; node -e "console.log('Tests 500 passed')"` starts with
 * vitest and then prints a summary it did not earn.
 *
 * A chain is fine when every command in it runs a suite - `npm run test
 * --workspace a && npm run test --workspace b`, or a list of `tsx test/x.test.ts`
 * runs. Refusing those outright refused a repository its own test script. What is
 * refused is a chain with a segment that is not a suite run, because then the
 * numbers could be the project's own.
 */
function startsWithRunner(script: string): boolean {
  const segments = script.split(/&&|\|\||;/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every(segmentRunsTests);
}

/** File shapes only a compiler or bundler produces. */
const ARTEFACT_EXT =
  /\.(?:map|class|o|obj|wasm|d\.ts|rlib|a|so|dylib|pdb|js|mjs|cjs|pyc)$/i;
const OUTPUT_DIRS = ["dist", "build", "out", "target", "classes", "lib", "artifacts"];

/** Every file's size and mtime, so a build's output can be told from a stamp. */
function snapshotTree(dir: string): Map<string, string> {
  const snapshot = new Map<string, string>();
  for (const file of walkAll(dir)) {
    try {
      const st = lstatSync(join(dir, file));
      if (!st.isFile()) continue;
      snapshot.set(file, `${st.size}:${st.mtimeMs}`);
    } catch {
      continue;
    }
  }
  return snapshot;
}

/**
 * A build script whose only effect is to print something or stamp a file. This
 * is a denylist, not an allowlist: a script never earns the gate by what it says.
 */
function isTrivialBuild(script: string): boolean {
  const body = script
    .replace(/&&|;/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (body.length === 0) return true;
  return body.every(
    (line) =>
      /^(?:true|:|exit\s+0|echo\b|printf\b|date\b|touch\b|mkdir\b|cp\b|ln\b|sleep\b)/.test(line) ||
      /^(?:\/bin\/)?(?:echo|printf|date|touch)\b/.test(line)
  );
}

/**
 * The verifier compiling the sources itself, for the case where the project's
 * build writes nothing to the tree (`go build ./...`, `node --check`, a type
 * check with --noEmit). Returns true only when a real compiler or parser ran
 * over at least one source file and every one of them was accepted.
 */
let lastCompileError = "";

async function compileSources(dir: string, plan: Plan): Promise<boolean | null> {
  const sources = walkAll(dir).filter(
    (f) => !/^(?:node_modules|\.git|dist|build|out|target|coverage)\//.test(f) && !/\.(?:test|spec)\./.test(f)
  );
  // Any source root, not just one at the top: a workspace package keeps its
  // sources at packages/<name>/src/.
  const jsFile = (f: string) =>
    /\.(?:js|mjs|cjs)$/.test(f) &&
    !/(?:^|\/)(?:test|tests|__tests__|node_modules|\.git)\//.test(f);
  let js = sources.filter((f) => jsFile(f) && /(?:^|\/)(?:src|lib|app)\//.test(f)).slice(0, 200);
  if (js.length === 0) {
    // A project small enough to keep its sources at the root still compiles.
    js = sources.filter((f) => jsFile(f) && !/^(?:build|esbuild|rollup|vite\.config)\.(?:m?js|cjs)$/.test(f)).slice(0, 200);
  }
  if (js.length > 0) {
    // The node that runs the verifier is not always on the sandbox PATH or under
    // /usr: a CI runner installs it under /opt, which is not bound, and then the
    // check fails with ENOENT while the project's own build passed. Resolve it on
    // the host and mount its directory read-only.
    const nodeBin = whichBinary("node") ?? process.execPath;
    const nodeDir = dirname(nodeBin);
    const check = async (files: string[]) =>
      await runInSandbox(
        { cmd: nodeBin, args: ["--check", ...files], cwd: dir, binds: [dir], roBinds: [nodeDir] },
        90_000
      );
    const run = await check(js.map((f) => join(dir, f)));
    if (run.ok) return true;
    // Node 20 treats a .js file as CommonJS unless package.json says "module",
    // so `export` in an untagged .js file fails --check there even though the
    // project's own build accepts it. Parse those files again as modules.
    const shadow = join(dir, ".covenant-parse");
    try {
      rmSync(shadow, { recursive: true, force: true });
      mkdirSync(shadow, { recursive: true });
      const copies = js.map((f, i) => {
        const to = join(shadow, `f${i}.mjs`);
        writeFileSync(to, readFileSync(join(dir, f)));
        return to;
      });
      const retry = await check(copies);
      lastCompileError = retry.ok ? "" : `${retry.stderr || retry.stdout}`.slice(0, 300);
      return retry.ok;
    } finally {
      rmSync(shadow, { recursive: true, force: true });
    }
  }
  if (existsSync(join(dir, "go.mod"))) {
    // The sandbox PATH is a fixed, minimal one, so the toolchain is resolved on
    // the host and invoked by absolute path (it lives under /usr, which is bound).
    const goBin = whichBinary("go");
    if (!goBin) return null;
    // Same module cache and environment the plan's own build uses: without the
    // cache this compile fails offline and an honest crate looks unbuilt.
    const run = await runInSandbox(
      {
        cmd: goBin,
        args: ["build", "./..."],
        cwd: dir,
        binds: [dir],
        ...(plan.build?.roBinds ? { roBinds: plan.build.roBinds } : {}),
        ...(plan.build?.env ? { env: plan.build.env } : {}),
      },
      240_000
    );
    return run.ok;
  }
  if (existsSync(join(dir, "Cargo.toml"))) {
    // `cargo build` on an already-built tree changes nothing, so the artefact
    // scan sees no output even though the crate compiles. Check it ourselves.
    const cargoBin = whichBinary("cargo") ?? "cargo";
    const run = await runInSandbox(
      {
        cmd: cargoBin,
        args: ["check", "--offline"],
        cwd: dir,
        binds: [dir],
        ...(plan.build?.roBinds ? { roBinds: plan.build.roBinds } : {}),
        ...(plan.build?.env ? { env: plan.build.env } : {}),
      },
      240_000
    );
    return run.ok;
  }

  const tsconfig = join(dir, "tsconfig.json");
  const tsc = join(dir, "node_modules", ".bin", "tsc");
  if (existsSync(tsconfig) && existsSync(tsc)) {
    const run = await runInSandbox({ cmd: tsc, args: ["--noEmit"], cwd: dir, binds: [dir] }, 180_000);
    return run.ok;
  }
  const py = sources.filter((f) => f.endsWith(".py") && !/^tests?\//.test(f)).slice(0, 200);
  if (py.length > 0) {
    // The interpreter that will run the tree is the one that should check it. This is
    // the plan's own build step with different arguments, cloned rather than assembled
    // field by field, so it carries the venv's python, the venv bind, the read-only
    // binds and the environment. A bare `python3` here resolved to the host's
    // interpreter and ignored the venv, so a tree whose syntax needs the venv's python
    // passed the suite and failed the compile proof - and on a host without
    // /usr/bin/python3 the proof execs nothing and the tree is told it does not
    // compile. Assembling a step from the fields you remember is how the venv got
    // dropped the first time; a clone cannot forget a field the next one gains.
    const args = ["-m", "py_compile", ...py.map((f) => join(dir, f))];
    const base = plan.build && existsSync(plan.build.cmd) ? plan.build : null;
    const run = await runInSandbox(
      base ? { ...base, args, cwd: dir } : { cmd: "python3", args, cwd: dir, binds: [dir] },
      120_000
    );
    return run.ok;
  }
  void plan;
  return null;
}

/**
 * Did the declared build compile the tree? The second half of the build gate's one
 * decision, kept as a function so the gate itself reads as a single expression:
 * `exited && proof.proven`.
 */
async function proveCompiled(
  dir: string,
  plan: Plan,
  beforeBuild: Map<string, string>
): Promise<{ proven: boolean; detail: string; reason?: string }> {
  // A changed tree is not evidence of compilation - `date > stamp.txt` changes the
  // tree - and a script that says "tsc" is not evidence either. What counts is an
  // artefact a compiler produces: a class, object, wasm, source map or declaration
  // file, or a build output directory holding more than a stamp.
  const artefacts = newArtefacts(dir, beforeBuild);
  const declared = declaredBuildScript(dir);
  // "a file, or the word" was the old test: `date > stamp.txt` changed the tree
  // and `echo tsc` said the word, and both counted as a build. Neither does now.
  // The gate rests on output a compiler made, or on the verifier compiling the
  // sources itself. A build script that does nothing but echo or stamp a file
  // cannot borrow that evidence.
  const trivial = declared !== null && isTrivialBuild(declared);
  // Unconditionally, and before any artefact is trusted: a hand-written out.wasm
  // next to a source file that does not parse must not pass. An artefact only
  // carries the gate for an ecosystem the verifier has no compiler for; where it
  // can compile, it does.
  const compiled = await compileSources(dir, plan);
  const proven = compiled === true || (compiled === null && artefacts.length > 0);
  if (!trivial && proven) {
    return {
      proven: true,
      detail:
        compiled === true
          ? "the verifier's own compile of the sources succeeded"
          : `${artefacts.length} compiler artefacts`,
    };
  }
  return {
    proven: false,
    detail: `build exited 0 but ${artefacts.length === 0 ? "left no compiler artefact" : "did not compile the sources"} (\`${(declared ?? plan.build!.cmd).slice(0, 60)}\`)${trivial ? " and its script only echoes or stamps a file" : ""}${lastCompileError ? `; the verifier's compile said: ${lastCompileError.replace(/\s+/g, " ").slice(0, 160)}` : ""}`,
    reason: trivial
      ? "the build script only prints text or writes a non-compiled file, so it is not a build"
      : artefacts.length === 0
        ? "the build exited 0 without producing an artefact a compiler makes (class, object, wasm, source map, declaration or build output), and the verifier's own compile of the sources did not succeed, so compilation was not proven"
        : "the build produced an artefact but the sources do not compile, so the artefact was not made from them",
  };
}

/**
 * Files the build created or changed that look like compiler output. A text file
 * named stamp.txt is not one; a dist/ holding a single touched file is not one.
 */
function newArtefacts(dir: string, before: Map<string, string>): string[] {
  const found: string[] = [];
  for (const file of walkAll(dir)) {
    if (/^(?:node_modules|\.git)\//.test(file)) continue;
    let st;
    try {
      st = lstatSync(join(dir, file));
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    const signature = `${st.size}:${st.mtimeMs}`;
    if (before.get(file) === signature) continue;
    const inOutputDir = OUTPUT_DIRS.some((d) => file.startsWith(`${d}/`));
    if (ARTEFACT_EXT.test(file) || inOutputDir) found.push(file);
  }
  return found;
}

/** The package.json build script, when the project declares one. */
function declaredBuildScript(dir: string): string | null {
  try {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) return null;
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, string> };
    const script = parsed.scripts?.build?.trim();
    return script && script.length > 0 ? script : null;
  } catch {
    return null;
  }
}

/** The tree hash, minus directories that a build does not write into. */
function hashTreeSans(dir: string, skip: string[]): string {
  const tree = createHash("sha256");
  for (const file of walkAll(dir).sort()) {
    if (skip.some((d) => file === d || file.startsWith(`${d}/`))) continue;
    let bytes: Buffer;
    try {
      if (!lstatSync(join(dir, file)).isFile()) continue;
      bytes = readFileSync(join(dir, file));
    } catch {
      continue;
    }
    tree.update(`${file}\u0000${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  return tree.digest("hex");
}

/** A build script that exits 0 without compiling anything is not a build. */
function noopBuildScript(dir: string): string | null {
  try {
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath)) return null;
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { scripts?: Record<string, string> };
    const script = parsed.scripts?.build?.trim();
    if (!script) return null;
    return /^(?:true|:|exit 0|echo(?:\s+.*)?)$/.test(script) ? script : null;
  } catch {
    return null;
  }
}

/**
 * Whether a failed build's output holds a compiler diagnostic or only a wall.
 *
 * A compiler diagnostic names a source location; an environment failure - a
 * read-only CARGO_HOME, an unwritable target directory, a missing tool - does not.
 * The rule is deliberately narrow and the same in both engines, so a MATCH on a
 * failing build means both engines saw the same kind of failure.
 */
/**
 * What a failed build's output is evidence of.
 *
 * The return type has no "none" and cannot: a build that failed always has an answer,
 * and "no diagnostic" is not one - it is the absence of one. The string "none" is
 * produced for a *pass* at the one call site that knows the build passed, so a code path
 * holding a failure cannot reach it. That is the whole point of the type: the binary
 * said "none" for a failed build for an afternoon because the wrong value was spellable.
 */
type BuildDiagnostic = "compiler" | "environment";

function buildDiagnostic(output: string): BuildDiagnostic {
  if (!output.trim()) {
    // Nothing was printed. That is not a compiler rejecting the source; it is a build
    // that never got far enough to say anything.
    return "environment";
  }
  const lines = output.split("\n");
  const rustcSpan = lines.some((l) => l.trimStart().startsWith("--> "));
  for (const line of lines) {
    if (line.includes(" - error TS")) return "compiler";
    if (line.includes(": error:") || line.includes(": fatal error:")) return "compiler";
    if (line.startsWith("error[")) return "compiler";
    if (rustcSpan && line.startsWith("error: ")) return "compiler";
  }
  return "environment";
}

function firstFailure(output: string): string {
  const clean = stripAnsi(output);
  const line = clean
    .split("\n")
    .map((l) => l.trim())
    .find((l) => /error|failed|cannot|not found|revert/i.test(l) && l.length > 8);
  return line ? line.slice(0, 200) : "";
}

// ─── Reporter files ──────────────────────────────────────────

type ReporterKind = "node-tap" | "vitest-json" | "jest-json" | "mocha-json" | "pytest-junit";

/**
 * Which runner can be made to write a machine-readable report, and whether the
 * project's own test command is that runner rather than a script that wraps it.
 *
 * A delegating script (a monorepo root running its workspaces, a Makefile) has
 * no reporter we can point at a file without reimplementing the project's own
 * invocation, so it keeps the stdout path and says so in metrics.
 */
/**
 * The declaration a tree brings for its own runner, if it has a valid one.
 * A malformed declaration returns null here and the tree is refused by the
 * normal path; the reasons for refusing a declaration are in evidence-hatch.ts.
 */
function readEvidenceDeclaration(dir: string): EvidenceDeclaration | null {
  const declared = join(dir, DECLARATION_PATH);
  // Exactly this path, and nothing that merely resolves to it. lstat does not
  // follow links, so a symlink is refused here; a directory with that name is
  // refused; and the real path of a file we accept must be that file in the root
  // itself, which rules out a link chain pointing at it from elsewhere.
  let stat;
  try {
    stat = lstatSync(declared);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  try {
    if (resolve(realpathSync(declared)) !== resolve(join(dir, DECLARATION_PATH))) return null;
  } catch {
    return null;
  }
  const raw = readText(declared);
  if (raw === null) return null;
  const parsed = parseDeclaration(raw);
  return parsed.ok ? parsed.declaration : null;
}

/**
 * The reporters this engine can read, as a table rather than as a comment beside an
 * if-chain.
 *
 * These were implicit in the branches of reporterFor, which made a new runner a guess
 * rather than a visible addition, and made a difference between this engine and the
 * binary read as a row disagreement rather than as one of them not knowing a runner.
 * The table is what reporterFor reads now: a family that is not on it gets no reporter,
 * and its output would land as zero executed, which is a measurement-shaped absence.
 *
 * `shape` is the test the project's own script has to pass before its output can be
 * read as this reporter's: a script that wraps the runner in something else keeps the
 * stdout path. pytest has none - the family is the runner - which is why its entry has
 * no shape and every pytest tree is read from junit xml.
 *
 * When a runner is added here it is added in the binary too, in the same commit.
 */
const RECOGNISED_REPORTERS: { family: string; reporter: string; kind: ReporterKind; shape?: RegExp }[] = [
  { family: "pytest", reporter: "junit xml", kind: "pytest-junit" },
  { family: "node-tap", reporter: "tap", kind: "node-tap", shape: /^--test\b/ },
  { family: "vitest", reporter: "vitest-json", kind: "vitest-json", shape: /^(?:npx\s+(?:--no-install\s+)?)?vitest\b/ },
  { family: "jest", reporter: "jest-json", kind: "jest-json", shape: /^(?:npx\s+(?:--no-install\s+)?)?jest\b/ },
  { family: "mocha", reporter: "mocha-json", kind: "mocha-json", shape: /^(?:npx\s+(?:--no-install\s+)?)?mocha\b/ },
];

function reporterFor(plan: Plan): ReporterKind | null {
  const entry = RECOGNISED_REPORTERS.find((r) => r.family === plan.family);
  if (!entry) return null;
  if (!entry.shape) return entry.kind;
  const script = plan.testScript?.trim() ?? "";
  const first = script.split(/&&|;|\|\|/)[0].trim();
  // The runner may sit behind a runtime and its loader flags: `node --import tsx
  // --test` is Node's test runner with a TypeScript loader, and its output is TAP.
  const rest = runnerTokens(first).join(" ");
  return entry.shape.test(rest) ? entry.kind : null;
}

/**
 * The verifier's own toolchain. The runner must never come from the deliverable:
 * a devDependency of "vitest": "file:./vendor/vitest" installs the tree's own
 * binary into its node_modules, and that binary can write any report it likes.
 * Installed once per machine into a verifier-owned prefix and invoked by
 * absolute path.
 */
const TOOLCHAIN_DIR = join(tmpdir(), "covenant-verifier-toolchain");
let toolchainReady: string | null | undefined;
/**
 * The install itself, memoised as a promise rather than as a result.
 *
 * Cases now run several at a time, so two of them can reach the toolchain before either has
 * finished installing it. Memoising the result let both of them see "not installed yet" and
 * run npm install into the same directory at once - the same shape as the corpus work
 * directory, one layer in. Memoising the promise makes the second caller wait for the first.
 *
 * This is within a process. Two processes on one host still race on the directory, which is
 * the cross-process half and belongs with the cache-root item rather than here.
 */
let toolchainInstall: Promise<string | null> | null = null;
let toolchainBaseline: string | null = null;

/**
 * What the toolchain looked like when it was installed. Recomputed before and
 * after every run that uses it: the mount is read-only, and this is the check
 * for the case where it is not. A changed toolchain refuses the score rather
 * than reporting a result from a runner someone else wrote.
 */
function toolchainFingerprint(): string {
  const lines: string[] = [];
  for (const file of walkAll(TOOLCHAIN_DIR)) {
    try {
      const st = lstatSync(join(TOOLCHAIN_DIR, file));
      if (!st.isFile()) continue;
      lines.push(`${file}:${st.size}:${Math.round(st.mtimeMs)}`);
    } catch {
      continue;
    }
  }
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex");
}

function toolchainIntact(): boolean {
  if (toolchainBaseline === null) {
    toolchainBaseline = toolchainFingerprint();
    return true;
  }
  return toolchainBaseline === toolchainFingerprint();
}

async function ensureToolchain(): Promise<string | null> {
  if (toolchainReady !== undefined) return toolchainReady;
  if (toolchainInstall) return toolchainInstall;
  toolchainInstall = installToolchain();
  return toolchainInstall;
}

async function installToolchain(): Promise<string | null> {
  if (toolchainReady !== undefined) return toolchainReady;
  const bin = (name: string) => join(TOOLCHAIN_DIR, "node_modules", ".bin", name);
  if (existsSync(bin("vitest")) && existsSync(bin("jest")) && existsSync(bin("mocha"))) {
    toolchainReady = TOOLCHAIN_DIR;
    if (toolchainBaseline === null) toolchainBaseline = toolchainFingerprint();
    return toolchainReady;
  }
  try {
    mkdirSync(TOOLCHAIN_DIR, { recursive: true });
    writeFileSync(join(TOOLCHAIN_DIR, "package.json"), JSON.stringify({ name: "covenant-verifier-toolchain", private: true }));
    const run = await runCommand(
      "npm",
      ["install", "--no-audit", "--no-fund", "--ignore-scripts", "vitest@3", "jest@29", "mocha@10"],
      { cwd: TOOLCHAIN_DIR, timeoutMs: 240_000 }
    );
    toolchainReady = run.status === 0 ? TOOLCHAIN_DIR : null;
    if (toolchainReady) toolchainBaseline = toolchainFingerprint();
  } catch {
    toolchainReady = null;
  }
  return toolchainReady;
}

/** Where the verifier's own reporters live, next to the package's source. */
const EVIDENCE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "evidence");

/**
 * Our own invocation of the runner, pointed at a reporter the verifier supplies
 * and at the evidence pipe. Nothing here is a path inside the tree, and nothing
 * the tree configures can move it: a reporter named on the command line wins
 * over the project's config, and fd 3 belongs to the verifier.
 */
async function evidenceCommand(plan: Plan, kind: ReporterKind, token: string): Promise<Command> {
  // The plan's own environment first, then the two values the pipe needs. The
  // command run here is the plan's command, so everything it was given to start
  // has to survive into this copy of it.
  const env: Record<string, string> = {
    ...(plan.test!.env ?? {}),
    COVENANT_EVIDENCE_FD: "3",
    COVENANT_EVIDENCE_TOKEN: token,
  };
  // The plan's command, plus our reporter. The plan's writable mounts become
  // read-only here, because the tree must not be able to replace the runner
  // between the build and the test.
  //
  // HAZARD: plan.test is the source of truth for how the test command runs, and
  // this function re-derives its mounts and environment by hand. Any field added
  // to Command later is silently dropped here unless it is added in both places.
  //
  // That is not hypothetical: for a python tree plan.test.roBinds is the prefix
  // the venv's bin/python symlinks into, and dropping it mounted the venv without
  // the interpreter the venv points at. exec then failed with ENOENT, no events
  // reached the pipe, and the deliverable was failed for where the host keeps its
  // python - the same defect the plan fixed one commit earlier, alive on the one
  // path that re-derived the command instead of running the plan's.
  const roBinds = [
    ...new Set([EVIDENCE_DIR, ...(plan.test!.binds ?? []), ...(plan.test!.roBinds ?? [])]),
  ];
  if (kind === "node-tap") {
    // Keep whatever the tree needed to run its own suite - a TypeScript loader,
    // its file globs - and add only the reporter. Dropping the loader would run
    // Node against files it cannot parse and blame the project for it.
    const parsed = parseNodeTestCommand(plan.testScript ?? "");
    const files = parsed.globs.length ? expandTestGlobs(plan.test!.cwd, parsed.globs) : [];
    return {
      cmd: "node",
      args: [
        ...parsed.flags,
        "--test",
        // The reporter has to precede the files: node treats everything after the
        // first positional argument as another file, so a reporter named last was
        // ignored and node's own summary printed instead. With no files named it
        // discovers the suite itself, which is why the old command worked.
        `--test-reporter=${join(EVIDENCE_DIR, "node-test-reporter.mjs")}`,
        ...files,
      ],
      cwd: plan.test!.cwd,
      roBinds,
      env,
    };
  }
  if (kind === "pytest-junit") {
    return {
      cmd: plan.test!.cmd,
      args: ["-c", PYTEST_BOOTSTRAP],
      cwd: plan.test!.cwd,
      roBinds,
      env: { ...env, PYTHONPATH: EVIDENCE_DIR },
    };
  }
  const toolchain = await ensureToolchain() ?? "";
  const bin = (name: string) => join(toolchain, "node_modules", ".bin", name);
  const owned = { roBinds: [toolchain, ...roBinds], env };
  if (kind === "vitest-json") {
    return { cmd: bin("vitest"), args: ["run", `--reporter=${join(EVIDENCE_DIR, "vitest-reporter.mjs")}`], cwd: plan.test!.cwd, ...owned };
  }
  if (kind === "jest-json") {
    return { cmd: bin("jest"), args: [`--reporters=${join(EVIDENCE_DIR, "jest-reporter.cjs")}`], cwd: plan.test!.cwd, ...owned };
  }
  return {
    cmd: bin("mocha"),
    args: ["--reporter", join(EVIDENCE_DIR, "mocha-reporter.cjs")],
    cwd: plan.test!.cwd,
    ...owned,
  };
}

/** Loads the plugin from the verifier's directory, so the tree cannot replace it. */
const PYTEST_BOOTSTRAP =
  "import os,sys\n" +
  "sys.path[:0]=[p for p in ('src','.') if os.path.isdir(p)]\n" +
  "import pytest\n" +
  "raise SystemExit(pytest.main(['-q','--no-header','-p','no:cacheprovider','-p','covenant_pytest_plugin']))";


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
    // Node prints one of two summary shapes and which one is not the tree's
    // choice: the TAP reporter writes "# pass 2", the spec reporter writes
    // "ℹ pass 2". Reading only the first counted a suite that ran as zero tests
    // on any host whose node defaulted to spec - the same tree, same suite,
    // scored 0/fail on a CI runner and pass here.
    sumAll(/(?:#|ℹ)\s*pass (\d+)/, 1, 0);
    sumAll(/(?:#|ℹ)\s*fail (\d+)/, 0, 1);
  } else if (family === "vitest" || family === "jest") {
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
    // A test that ran and failed did execute. Counting only `--- PASS:` lines made
    // a failing suite look smaller than it was, so the run reported fewer executed
    // tests than it ran: passes and failures are both executed, and only skips are
    // not. The binary counts the same way, and both moved together.
    const passed = (text.match(/--- PASS: /g) || []).length;
    failed = (text.match(/--- FAIL: /g) || []).length;
    executed = passed + failed;
    if (executed === 0) {
      // non-verbose fallback: one ok line per package
      executed = (text.match(/^ok\s+\S+\s+\d+(?:\.\d+)?s\s*$/gm) || []).length;
      failed = (text.match(/^FAIL\s+\S+/gm) || []).length;
    }
  } else if (family === "cargo") {
    sumAll(/test result: \w+\. (\d+) passed; (\d+) failed/, 1, 2);
  } else if (family === "maven") {
    sumAll(/Tests run: (\d+), Failures: (\d+)/, 1, 2);
  } else if (family === "gradle") {
    sumAll(/(\d+) tests? completed/, 1, 0);
  }

  if (executed > 0 || failed > 0) return { executed, failed };

  // The command's family is a guess from the script it runs. A monorepo root
  // script that delegates to its workspaces ("npm run test --workspaces") is not
  // any single family, and a worker can wrap a real runner in its own script.
  // Read every summary the output actually carries and take the one that
  // reports the most executed tests, so a delegated runner is counted instead
  // of being scored as zero.
  let best = { executed: 0, failed: 0 };
  for (const candidate of ["node-tap", "vitest", "mocha", "pytest", "unittest", "go", "cargo", "maven", "gradle"] as TestFamily[]) {
    if (candidate === family) continue;
    const tally = tallyFamily(text, candidate);
    if (tally.executed > best.executed) best = tally;
  }
  return best;
}

/** One family's summary lines. Kept separate so the fallback can try them all. */
function tallyFamily(text: string, family: TestFamily): { executed: number; failed: number } {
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
    // Both of node's own summary shapes: "# pass 2" from the TAP reporter,
    // "ℹ pass 2" from the spec reporter. Reading one counted the other as zero.
    sumAll(/(?:#|ℹ)\s*pass (\d+)/, 1, 0);
    sumAll(/(?:#|ℹ)\s*fail (\d+)/, 0, 1);
  } else if (family === "vitest" || family === "jest") {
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
    // Passes and failures both executed. Same count as tallyTests, for the same
    // reason: a failing suite is not a smaller suite.
    const passed = (text.match(/--- PASS: /g) || []).length;
    failed = (text.match(/--- FAIL: /g) || []).length;
    executed = passed + failed;
    if (executed === 0) {
      executed = (text.match(/^ok\s+\S+\s+\d+(?:\.\d+)?s\s*$/gm) || []).length;
      failed = (text.match(/^FAIL\s+\S+/gm) || []).length;
    }
  } else if (family === "cargo") {
    sumAll(/test result: \w+\. (\d+) passed; (\d+) failed/, 1, 2);
  } else if (family === "maven") {
    sumAll(/Tests run: (\d+), Failures: (\d+)/, 1, 2);
  } else if (family === "gradle") {
    sumAll(/(\d+) tests? completed/, 1, 0);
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
/**
 * How deep a walk goes. The scoring walk and the snapshot walk carry their own
 * numbers, and both engines share them: a cap that differs between engines is the
 * same class of defect as a directory list that differs between them, and a credential
 * thirteen levels down was a finding in one engine and not the other under a rule that
 * said they could not disagree about what they read.
 *
 * The cap exists at all so a pathological tree cannot make a walk unbounded; 16 is the
 * deeper of the two historical numbers, and the snapshot walk takes it because lowering
 * it would quietly stop finding a credential at that depth, which is the wrong
 * direction for a secrets scan.
 */
const SCORING_WALK_DEPTH = 12;
const SNAPSHOT_WALK_DEPTH = 16;

export function walk(dir: string, prefix = "", depth = 0): string[] {
  if (depth > SCORING_WALK_DEPTH) return [];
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
      // lstat, not stat: a symlink to /etc/passwd or to /dev/zero must not be
      // read as if it were part of the deliverable.
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      out.push(...walk(full, relPath, depth + 1));
    } else if (stat.isFile()) {
      out.push(relPath);
    }
  }
  return out;
}

export function isSourceFile(relPath: string): boolean {
  return SOURCE_EXTS.has(extname(relPath).toLowerCase());
}

export function isTestFile(relPath: string): boolean {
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

/**
 * The shapes a function or method definition takes in the languages this engine
 * reads. Recognition is by shape because there is no parser per language here,
 * and there cannot be one: the verifier runs on a host with no per-language
 * toolchain, which is the same reason the plan detection is written by hand.
 */
const CALLABLE_START = [
  /(?:^|[^\w$])(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*[A-Za-z_$][\w$]*\s*\(/,
  /(?:^|[^\w$])(?:pub\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+[A-Za-z_]\w*\s*[<(]/,
  /(?:^|[^\w$])func\s+(?:\([^)]*\)\s*)?[A-Za-z_]\w*\s*[<(]/,
  /(?:^|[^\w$])(?:async\s+)?def\s+[A-Za-z_]\w*[!?]?\s*\(/,
  /(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?function\b/,
  // A method signature, with any modifiers and an optional return type in front
  // of the name: `public long cents() {`, `static Money of(...) {`, `get x() {`.
  /^(?:(?:public|private|protected|internal|static|async|readonly|override|final|virtual|abstract|external|pure|view|payable|constructor|operator|get|set)\s+)*(?:<[^>]*>\s*)?(?:[A-Za-z_$][\w$<>\[\],.?]*\s+)?[A-Za-z_$][\w$]*\s*\([^;{}]*\)\s*(?::\s*[^{]+)?\{\s*$/,
  // A signature whose parameter list wraps: the name and `(` are the whole line,
  // and the body's `{` arrives only after the parameters.
  /^(?:(?:public|private|protected|internal|static|async|readonly|override|final|virtual|abstract|external|pure|view|payable|constructor|operator|get|set)\s+)*(?:<[^>]*>\s*)?(?:[A-Za-z_$][\w$<>\[\],.?]*\s+)?[A-Za-z_$][\w$]*\s*\($/,
  // A class field holding a function: `handle = (e) => {` or `handle: Handler = () => {`.
  /^(?:(?:public|private|protected|static|readonly)\s+)*[A-Za-z_$][\w$]*\s*(?::\s*[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
];

/**
 * Words that open a block in a statement rather than a definition, per language.
 *
 * The rule is reservedness, and that is the line this table is drawn on: a word
 * is listed for a language only when that language cannot use it as an
 * identifier, so excluding it can never hide a real definition. It is also why
 * the list is per language instead of one list for all of them. `match (x) {` is
 * a Rust `match` statement and an ordinary String method in JavaScript; `loop`,
 * `when`, `until` and `foreach` are reserved in some languages read here and
 * legal identifiers in others. One list for every language is what counted
 * `while (value >= 1024) {` as a callable in a JavaScript module - the defect
 * this fixes - and the naive repair, adding words to that list, excludes a method
 * actually called `match`. A function called `filter` or `map` is in no list:
 * neither is a keyword anywhere, and a lambda bound to a name is a definition.
 *
 * An extension with no entry excludes nothing. Over-counting a callable is the
 * safe direction: a wrong denominator in a sentence is a wrong number, while a
 * wrong exclusion hides a definition, and a language this table cannot name may
 * allow any word at all as an identifier. C and C++ are the cases that proved it:
 * they are in SOURCE_EXTS, they allow `match`, `loop`, `foreach`, `when` and
 * `until` as function names, and a shared list that excluded those words stopped
 * counting a C function called `match`.
 *
 * There is no union of these lists, and no caller reads them without a file. Both
 * counters - the names a file defines and the logic-line scan - take the file, so
 * `match (p) {` is one thing in a .js file and another in a .rs file, and a
 * JavaScript method named `match`, `loop` or `foreach` is a callable to both of
 * them or to neither.
 */
const JS_CONTROL_FLOW = ["if", "for", "while", "switch", "catch", "with"];
/** C reserves these and nothing else that opens a block with a head. */
const C_CONTROL_FLOW = ["if", "for", "while", "switch", "do"];
/** C++ adds catch; `try` opens a block with no parenthesised head. */
const CPP_CONTROL_FLOW = ["if", "for", "while", "switch", "do", "catch"];
const CONTROL_FLOW: Record<string, readonly string[]> = {
  ".js": JS_CONTROL_FLOW,
  ".mjs": JS_CONTROL_FLOW,
  ".cjs": JS_CONTROL_FLOW,
  ".jsx": JS_CONTROL_FLOW,
  ".ts": JS_CONTROL_FLOW,
  ".tsx": JS_CONTROL_FLOW,
  ".mts": JS_CONTROL_FLOW,
  ".cts": JS_CONTROL_FLOW,
  ".py": ["if", "elif", "for", "while", "with", "except"],
  ".rs": ["if", "for", "while", "match"],
  ".go": ["if", "for", "switch", "select"],
  ".cs": ["if", "for", "foreach", "while", "switch", "catch", "when", "using", "lock"],
  ".java": ["if", "for", "while", "switch", "catch", "synchronized", "try"],
  ".kt": ["if", "for", "while", "when", "catch"],
  ".sol": ["if", "for", "while", "catch", "do"],
  ".rb": ["if", "unless", "for", "while", "until", "when"],
  ".php": ["if", "for", "foreach", "while", "switch", "catch"],
  ".c": C_CONTROL_FLOW,
  ".h": C_CONTROL_FLOW,
  ".cpp": CPP_CONTROL_FLOW,
};

/** The leading identifier on a line, when it has one. */
function leadingWord(line: string): string | null {
  return line.match(/^([A-Za-z_$][\w$]*)/)?.[1] ?? null;
}

/**
 * Whether a line opens a block in a statement rather than a definition.
 *
 * The file is required: a word is excluded only where that language reserves it,
 * so a caller with no file would have to guess a language, and a guess here either
 * hides a definition or counts a statement as one. A file whose language is not in
 * the table excludes nothing, for the reason the table's comment gives.
 */
function isControlFlowLine(line: string, file: string): boolean {
  const words = CONTROL_FLOW[extname(file).toLowerCase()] ?? [];
  const word = leadingWord(line);
  return word !== null && words.includes(word);
}

/**
 * Whether a word opens a block in the file's language, and so is not an
 * identifier there.
 *
 * The line-level guard above reads the line's leading word, which is enough for
 * a shape whose name comes first. A shape that carries a return type puts the
 * name further in, and there the statement `else if (x) {` reads as a definition
 * called `if`. No language in the table allows that as an identifier, so the
 * captured name is checked the same way the leading word is. An extension with
 * no entry still excludes nothing.
 */
function isControlFlowWord(word: string, file: string): boolean {
  return (CONTROL_FLOW[extname(file).toLowerCase()] ?? []).includes(word);
}

/**
 * `TYPE NAME(...) {` - a definition that carries a return type.
 *
 * C, C++, Java, C#, Kotlin and Scala write the return type between the modifiers
 * and the name, and without this shape `int main (void) {` and `public int size
 * () {` were not callables in any language: a tree in any of them contributed
 * almost nothing to the callable count.
 *
 * The type is read as a run of whole tokens - identifiers, `*`, `&`, `::`,
 * generics, arrays, commas and spaces - so a partial identifier cannot be split
 * across the boundary (`match (p) {` offers no typed name at all), and the name
 * is the first identifier followed by an argument list and an opening brace.
 * Every character before the name has to be one of those, which is what keeps
 * `const parse = (text) => ...` out: `=` is not a type character.
 */
const TYPED_DEFINITION =
  // A definition that carries a return type, with any leading annotation and any
  // trailing qualifier: `int main (void) {`, `char * copy (const char *) {`,
  // `void foo () const {`, `@Override public int size () {`.
  //
  // The lookahead is the part that keeps a statement out. A prefix that is one
  // bare word is not evidence of a type, and `go func () {`, `defer func () {`,
  // `return func () {` and `new Runnable () {` all read as definitions without
  // it - four ordinary statements that would each add a phantom to the
  // denominator, which is the `while` failure one shape over.
  /^(?:@[A-Za-z_$][\w$.]*\s*)*(?:[A-Za-z_$][\w$]*(?![A-Za-z0-9_$])|[&*:<>,.\[\]]|\s)+?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?:(?:const|override|final|noexcept|volatile|&&?)\s*)*(?:throws\s+[^;{]*?)?\{/;

/**
 * The third answer, as one pure decision.
 *
 * `evaluated: false` is only honest when the unread clause is the only thing
 * standing between the tree and a pass. Three cases must not reach it:
 *
 * - a clause that could be read failed, because the gate measured that and the
 *   client needs the finding ("1 of 2 test files contain no code"), not a shrug;
 * - the surface clause itself failed on what it could read, because adding the
 *   unread file's callables can only raise the denominator, so the fraction falls
 *   and no content in that file could have made it pass - the failure is decided,
 *   not ambiguous;
 * - the gate passed, in which case there is nothing to refuse.
 *
 * So the third answer is exactly `surfaceUnmeasured && restOk && publicOk`, and a
 * gate that carries it is never also a pass. Kept as a function rather than
 * inline because it is the whole rule and a table can pin every row of it.
 */
export function testSubstanceOutcome(
  surfaceUnmeasured: boolean,
  restOk: boolean,
  publicOk: boolean
): { evaluated: false | undefined; passed: boolean } {
  const unreadOnlyBlocker = surfaceUnmeasured && restOk && publicOk;
  return {
    evaluated: unreadOnlyBlocker ? false : undefined,
    passed: restOk && publicOk && !unreadOnlyBlocker,
  };
}

/**
 * The words that open a statement rather than name a type, per language, so a
 * typed shape cannot begin with one.
 *
 * `new` is the reason this is per language rather than one list: in Java
 * `new Runnable () {` is an anonymous class, and in C# `new public void Foo () {`
 * is a real definition that hides a base member. One list would have to be wrong
 * about one of them, and an exclusion that hides a definition is the failure this
 * whole family of checks exists to prevent.
 */
/**
 * The words every language read here reserves, so none of them can name a
 * definition in any of them.
 */
const STATEMENT_WORDS_EVERYWHERE = [
  "return",
  "else",
  "case",
  "do",
  "try",
  "throw",
  "await",
  "goto",
  "break",
  "continue",
];

/**
 * The languages that reserve `yield` outright.
 *
 * JavaScript reserves it, Python and Ruby make it a keyword, and Rust keeps it
 * in its reserved-for-future-use list. Every other language read here allows it
 * as an identifier: C and C++ reserve `co_yield` and not `yield`, so
 * `yield (int x) {` is a constructor for a class called `yield`; Go, Kotlin and
 * Solidity have no such keyword at all; Java's `yield` is a restricted
 * identifier that may name a method; C#'s is contextual; and PHP 7 allows it as
 * a method name.
 *
 * `yield` used to sit in the one list every language shared, which hid exactly
 * that C++ definition from the scan while the counter counted it - the exclusion
 * #24's floor forbids, since the language does not reserve the word.
 */
const YIELD_RESERVED = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".py",
  ".rb",
  ".rs",
]);

function statementWords(ext: string): readonly string[] {
  const common = YIELD_RESERVED.has(ext)
    ? [...STATEMENT_WORDS_EVERYWHERE, "yield"]
    : STATEMENT_WORDS_EVERYWHERE;
  switch (ext) {
    case ".go":
      return ["go", "defer", "range", "chan", ...common];
    case ".java":
    case ".kt":
      return ["new", ...common];
    case ".cs":
      return common;
    default:
      return common;
  }
}


/**
 * Whether the line is a `NAME(...) {` call whose argument list holds a function
 * literal.
 *
 * This is the rule the bare shape's lookahead applies, read from the argument
 * list itself. The scan needs it in its own right: the signature rules in
 * CALLABLE_START read a name, an argument list and a brace in
 * `co(function* () {` and in `run(function* main() {`, and neither can see
 * inside the parentheses. Rust's `is_callable_start` has carried the same guard
 * since the express false positive.
 */
function bareCallHoldsFunctionLiteral(line: string): boolean {
  const head = /^\s*(?:public|private|protected|static|async|readonly|\s)*[A-Za-z_$][\w$]*\s*\(/.exec(line);
  if (head === null) return false;
  const open = head[0].length - 1;
  let depth = 0;
  let close = -1;
  for (let i = open; i < line.length; i += 1) {
    if (line[i] === "(") depth += 1;
    else if (line[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  // A line whose argument list is not closed on this line - the body's `{` is
  // the last character - is read to the end, which is what Rust's
  // bare_params_hold_a_function does.
  const args = close < 0 ? line.slice(open + 1) : line.slice(open + 1, close);
  return FUNCTION_LITERAL_IN_ARGS.test(args);
}

/**
 * Whether a line starts a definition, in the file's own language.
 *
 * The file is not optional. This is the guard the name counter applies too, and
 * the two have to agree about what a callable is: the scan's count is the
 * logic-line denominator and the draw a mutation sample is taken from, while the
 * counter's count is the tree's callable total, so a definition one of them sees
 * and the other does not is a number stated against the wrong denominator. A
 * JavaScript method named `match` used to be exactly that.
 */
/**
 * The modifiers a line may carry before a name, for the one question the scan asks
 * that the shapes cannot: whether a wrapped parameter list belongs to a bare method
 * name or to a name after a return type. `static class (` is a method whose name is
 * `class`; `int volatile (` is not a name at all.
 *
 * `export` and `default` are deliberately not here. They are module and declaration
 * keywords, never a modifier in front of a method name, so no definition this reads
 * has them before its name. `export default class (` is not valid JavaScript at all -
 * a class declaration takes a name or a `{` after `class`, and a method in a class
 * body cannot carry `export` - so the line is refused rather than counted, and the
 * regex below is not widened to reach it. That keeps this list and CALLABLE_START
 * agreeing about the shape instead of one anticipating what the other cannot reach.
 */
const LEADING_MODIFIERS = /^(?:(?:public|private|protected|static|async|readonly|abstract|final|virtual|override|inline|extern|synchronized|native)\s+)*/;

function isCallableStart(line: string, file: string): boolean {
  const ext = extname(file).toLowerCase();
  if (isControlFlowLine(line, file)) return false;
  // A word that opens a statement rather than naming a type cannot begin a
  // definition, and the shape that carries a return type reads `else if (x) {`
  // and `return function () {` as one. The scan has always excluded these lines;
  // now that it reads the file's language instead of the union, `return`, `else`,
  // `do` and `try` are no longer in the list it reads, so the same words are
  // checked here from the table that says which of them open a statement in this
  // language. Without this the per-language change would have counted them.
  // The counter's own decision first, because it is the authority on the shapes
  // they share: a JavaScript method named `do` is a definition there, so it is a
  // start here, and the statement-word check below is for the shapes only this
  // scan reads. A shape only the counter knows is a definition with no start line
  // here: its body lines are not logic, and mutation has nothing to draw from
  // there. The typed shape was exactly that - `@Override public int size () {` and
  // `void foo () const {` were callables to the counter and zero callable starts
  // to the scan.
  if (definitionName(line, file) !== null) return true;
  // A call whose last argument is a function literal is a call, whatever shape
  // the rest of the line has: `co(function* () {` is not the definition of `co`,
  // and reading it as a start put a call in the logic-line count and in the
  // mutation draw. The counter reads this rule in the bare shape's lookahead; the
  // scan reads it here, so the two cannot disagree about the same line.
  if (bareCallHoldsFunctionLiteral(line)) return false;
  const leading = leadingWord(line);
  // A bare method name whose parameter list wrapped is judged as a method name, not
  // as the word a line opens with: `return (` is a method called `return` in a class
  // body, while `return x;` opens a statement. The counter reads the same line the
  // same way; this check is the one that has to know which of the two it is.
  const leadingWrapped = /([A-Za-z_$][\w$]*)\s*\(\s*$/.exec(line);
  const leadingIsBareName =
    leadingWrapped !== null &&
    leadingWrapped[1] === leading &&
    line.slice(0, leadingWrapped.index).replace(LEADING_MODIFIERS, "").trim() === "";
  if (leading !== null && !mayNameDefinition(leading, ext, leadingIsBareName ? "method" : "leading")) return false;
  // The scan reads shapes the counter does not, and every one of them names
  // something: the name before a trailing `(`, or the name a typed signature
  // carries. Which table judges that name depends on whether a type sits before it.
  // `int volatile (` is an identifier after a type and the reserved table answers.
  // `class (` is a bare method name whose parameter list wrapped - there is no type
  // on the line - and in JavaScript a method name may be any IdentifierName, so the
  // method table answers. Collapsing the two into one position made every wrapped
  // JavaScript method with a keyword name invisible: a 21-line file with `class (`
  // and `const (` wrapped and a one-line `delete (t) {` lost two of its three
  // definitions and 8 of its 10 logic lines.
  const typed = TYPED_DEFINITION.exec(line);
  if (typed !== null) {
    // A getter or setter is a property name behind an accessor keyword, not an
    // identifier behind a return type: `get default () {` names `default`.
    const position = accessorBeforeName(line, typed[1], ext) ? "method" : "identifier";
    if (!mayNameDefinition(typed[1], ext, position)) return false;
  } else {
    const wrapped = /([A-Za-z_$][\w$]*)\s*\(\s*$/.exec(line);
    if (wrapped !== null) {
      const before = line.slice(0, wrapped.index).replace(LEADING_MODIFIERS, "").trim();
      const position = before === "" ? "method" : "identifier";
      if (!mayNameDefinition(wrapped[1], ext, position)) return false;
    }
  }
  return CALLABLE_START.some((re) => re.test(line));
}

/** A line that carries code: not blank, not a comment, not punctuation alone. */
function isCodeLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  if (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("--") ||
    trimmed.startsWith("<!--")
  ) {
    return false;
  }
  // A closing brace, a lone parenthesis or a bare punctuation line is structure,
  // not logic.
  return /[A-Za-z0-9_$]/.test(trimmed);
}

/** Drop quoted strings and trailing line comments so braces inside them do not count. */
function stripLiterals(line: string): string {
  return line
    .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, "")
    // A regex literal holds braces as readily as code does (`/[{}]/`), so it is
    // stripped before brace counting. The lookbehind is the usual one: a slash
    // after an operator, an opening bracket or a keyword is a regex, a slash
    // after a value is division.
    .replace(/([=(,:;[!&|?{}]|\breturn\b|^)\s*\/(?![/*])(?:\\.|[^/\\\n])+\/[a-z]*/gi, "$1")
    .replace(/\/\/.*$/, "")
    .replace(/^\s*#.*$/, "");
}

/**
 * Logic lines inside function and method bodies.
 *
 * Indentation for Python (its blocks have no braces), brace depth everywhere
 * else. A definition line counts as one line of logic on its own, so a file of
 * one-line arrow functions is not invisible to the measure. Lines that only
 * close a block, blank lines and comments do not count.
 */
function callableLogicLines(content: string, file: string): number {
  return callableScan(content, file).count;
}

/**
 * The callable scanner, exposing the body lines it counted so mutation can pick
 * from them. Exported for the tests: the two counters must agree on how many
 * callables a file defines, and the only way to assert that is to run both.
 */
export function callableScan(content: string, file: string): { count: number; bodies: number[]; starts: number[] } {
  const lines = content.split("\n");
  const bodies: number[] = [];
  const starts: number[] = [];
  if (extname(file).toLowerCase() === ".py") {
    let count = 0;
    const defs: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (raw.trim() === "") continue;
      const indent = raw.length - raw.trimStart().length;
      const line = raw.trim();
      while (defs.length > 0 && indent <= defs[defs.length - 1]) defs.pop();
      if (isCallableStart(line, file)) {
        defs.push(indent);
        count += 1;
        starts.push(i);
        continue;
      }
      if (defs.length > 0 && indent > defs[defs.length - 1] && isCodeLine(line)) {
        count += 1;
        bodies.push(i);
      }
    }
    return { count, bodies, starts };
  }

  let count = 0;
  let depth = 0;
  const bodyDepths: number[] = [];
  let pendingBody = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    const callable = isCallableStart(line, file);
    if (callable) {
      count += 1;
      starts.push(i);
    } else if (bodyDepths.length > 0 && isCodeLine(line)) {
      count += 1;
      bodies.push(i);
    }

    const stripped = stripLiterals(line);
    const opens = (stripped.match(/\{/g) ?? []).length;
    const closes = (stripped.match(/\}/g) ?? []).length;
    if (opens > closes && (callable || pendingBody)) {
      // The body opens on this line (a signature ending in `{`, or the `{` on the
      // line after a signature that wrapped). Balanced braces on a parameter line
      // are a default value - `options = {}` - not a body: counting it opened a
      // body that closed immediately, cleared the pending signature, and left the
      // real `) {` opening nothing.
      bodyDepths.push(depth + 1);
      pendingBody = false;
    } else if (callable) {
      // A signature whose body opens later, or a one-line arrow that has none.
      pendingBody = !stripped.trimEnd().endsWith(";");
    } else if (pendingBody && stripped.includes(";")) {
      // A declaration that ends in a semicolon has no body; anything else is a
      // parameter list or return type still wrapping toward its `{`.
      pendingBody = false;
    }
    depth = Math.max(0, depth + opens - closes);
    while (bodyDepths.length > 0 && depth < bodyDepths[bodyDepths.length - 1]) bodyDepths.pop();
  }
  return { count, bodies, starts };
}

// ─── mutation evidence ──────────────────────────────────────

/**
 * How much of the small-tree claim rests on execution rather than on text.
 *
 * A line count inside a function body is still text: twenty-one assignments and
 * a `return input` reads the same as twenty-one lines of a parser. The only cheap
 * evidence that the suite proves the logic is to break the logic and see the
 * suite notice, so a small tree is scored by mutating statements in its callable
 * bodies and running its own test command against the mutated copy. A test that
 * only mentions the module - an import that is never used - lets every mutant
 * live, which is exactly the shape an import-string coupling check passed.
 *
 * Cost is bounded, and the bound is the suite's own speed rather than the size
 * of the tree. The unmutated suite is timed first: a suite that takes longer than
 * SLOW_SUITE_MS is refused by name instead of being scored, and a mutant's wall
 * clock is three times its baseline, so a timeout means "much slower than this
 * suite normally is" rather than "this suite is slow". Skipping the sample above
 * a line count was a bypass, not a cost decision: a 224-line body of constants
 * runs its suite in under a second and passed the gate untouched.
 */
const MUTATION_ATTEMPTS = 6;
const MUTATION_REQUIRED = 2;
/** Wall clock the whole sample may take, baseline runs included. */
const MUTATION_BUDGET_MS = 600_000;
/** How many packages a sample may visit before it stops looking. */
const MUTATION_PACKAGES = 2;
const PER_PACKAGE_BUDGET_MS = MUTATION_BUDGET_MS / MUTATION_PACKAGES;
/**
 * A package's suite is refused by name when its own run leaves no room for the
 * two kills inside the package's budget: mutating it would spend the budget on
 * baselines and report nothing. The mutant clock is three times the baseline, so
 * a timeout still means "much slower than this suite normally is".
 */
const SLOW_SUITE_MS = PER_PACKAGE_BUDGET_MS / MUTATION_REQUIRED;
const MUTANT_TIMEOUT_MIN_MS = 10_000;

/**
 * The control edit: one blank line between two adjacent top-level statements.
 *
 * A mutation kill is evidence of behaviour only if the suite would not have failed
 * on an edit that changes nothing. A suite that runs `prettier --check`, `eslint`,
 * `black --check` or `gofmt -l` fails on a comment, a trailing newline or a
 * renamed local, and it fails on every mutant for the same reason: the bytes
 * moved. Its kills say nothing about the logic, and the mutation score built from
 * them is a byte comparison wearing a behaviour's name.
 *
 * A single blank line between two top-level statements is the one edit every one
 * of those tools accepts. A suite that fails on it is watching bytes, and the
 * verifier cannot tell that apart from a suite that asserts nothing - which is why
 * a kill here is a refusal by name and not a zero.
 *
 * The safety property is the code-state scan, not the byte comparison. A blank line
 * inside a template literal leaves every non-whitespace byte in place and changes the
 * string's value, so an honest suite that asserts on that value fails and the control
 * accuses it of watching bytes. The scan is therefore per language, it knows each
 * language's literal forms, and where it cannot classify a form it refuses the whole
 * file rather than guessing: refusing an edit costs nothing, and a wrong edit costs a
 * false refusal against an honest tree.
 */

/** The languages this control may edit, and no others. */
type ControlLang = "js" | "py" | "go" | "rs";

/**
 * A language enters this list only when the scan below classifies every literal form
 * it has. `.jsx` and `.tsx` are absent because a JSX text node is not a literal the
 * scan can see - `<p>it's fine</p>` holds an apostrophe that is text - and C, C++,
 * Java and Ruby are absent for the same reason: raw strings, text blocks, heredocs
 * and `#{}` interpolation each need a rule this scan does not have.
 */
function controlLang(file: string): ControlLang | null {
  switch (extname(file).toLowerCase()) {
    case ".js":
    case ".mjs":
    case ".cjs":
    case ".ts":
    case ".mts":
    case ".cts":
      return "js";
    case ".py":
      return "py";
    case ".go":
      return "go";
    case ".rs":
      return "rs";
    default:
      return null;
  }
}

/**
 * Whether this line ends something, so a blank line after it sits between statements.
 *
 * A line ending in an operator, a comma, an open bracket or a backslash is still inside
 * the expression above it, and a blank line there is not between two statements at all.
 */
function controlEndsStatement(line: string): boolean {
  const t = line.replace(/\s+$/, "");
  const last = t.slice(-1);
  if (last === "" || "([{,+-*/%&|=<>?:\\".includes(last)) return false;
  return !(t.endsWith("&&") || t.endsWith("||") || t.endsWith("=>"));
}

/**
 * A line that continues the statement above it, so a boundary is not a boundary.
 */
const CONTROL_CONTINUATION = /^(?:\?\.|[)\]}.,:?]|&&|\|\||=>|[-+*/%&|^=<>]|\.|else\b|catch\b|finally\b|elif\b|except\b|while\b|case\b|default\b|then\b|do\b)/;

type ControlEvidence =
  | { state: "not_attempted" }
  | { state: "no_insertion_point"; detail: string }
  | { state: "survived"; file: string; line: number }
  | { state: "killed"; file: string; line: number; detail: string };

/**
 * Whether a `/` opens a regular expression rather than dividing.
 *
 * The classic distinction, and it is conservative in both directions: a `/` after a
 * value that is not followed by a space or `=` is neither a clear regex nor a clear
 * division, and the file is refused rather than guessed at.
 */
function controlRegexAllowed(prev: string | null, word: string): boolean {
  if (prev === null) return true;
  if ("(,=:[!&|?{};+-*%~^<>".includes(prev)) return true;
  return ["return", "typeof", "case", "in", "of", "new", "delete", "void", "instanceof", "do", "else", "yield", "await"].includes(word);
}

/**
 * Whether each line starts and ends in code, or null when the file holds a form the
 * scan cannot classify.
 */
/**
 * Exported to be unit-tested in isolation, and for nothing else. A fixture that
 * reached this through a whole verdict would be measuring the plan, the sandbox and
 * the suite as well as the scan, and a failure would not say which of them moved -
 * while the scan is the control edit's whole safety property and needs to be pinned
 * shape by shape. It is not a library entry point: production code calls it through
 * `controlEditSite`, and a caller outside this module has no reason to.
 */
export function controlCodeState(text: string, lang: ControlLang): { start: boolean[]; end: boolean[] } | null {
  switch (lang) {
    case "js":
      return scanJs(text);
    case "py":
      return scanPy(text);
    case "go":
      return scanGo(text);
    case "rs":
      return scanRs(text);
  }
}

/** JavaScript and TypeScript: quotes, template literals with `${ }`, regex literals. */
function scanJs(text: string): { start: boolean[]; end: boolean[] } | null {
  type M = "code" | "single" | "double" | "tmpl" | "block";
  const start: boolean[] = [];
  const end: boolean[] = [];
  let mode: M = "code";
  const interp: number[] = [];
  let prev: string | null = null;
  let word = "";
  for (const line of text.split("\n")) {
    start.push(mode === "code" && interp.length === 0);
    const chars = [...line];
    let i = 0;
    while (i < chars.length) {
      const ch = chars[i];
      const next = chars[i + 1];
      if (mode === "block") {
        if (ch === "*" && next === "/") {
          mode = "code";
          i += 2;
          continue;
        }
      } else if (mode === "single" || mode === "double") {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if ((mode === "single" && ch === "'") || (mode === "double" && ch === '"')) mode = "code";
      } else if (mode === "tmpl") {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "`") mode = "code";
        else if (ch === "$" && next === "{") {
          interp.push(0);
          mode = "code";
          i += 2;
          continue;
        }
      } else {
        if (interp.length > 0) {
          if (ch === "{") {
            interp[interp.length - 1] += 1;
            i += 1;
            continue;
          }
          if (ch === "}") {
            if (interp[interp.length - 1] === 0) {
              interp.pop();
              mode = "tmpl";
            } else {
              interp[interp.length - 1] -= 1;
            }
            i += 1;
            continue;
          }
        }
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") {
          mode = "block";
          i += 2;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
          mode = ch === "'" ? "single" : ch === '"' ? "double" : "tmpl";
          prev = ch;
          word = "";
          i += 1;
          continue;
        }
        if (ch === "/") {
          if (controlRegexAllowed(prev, word)) {
            let j = i + 1;
            let closed = false;
            let inClass = false;
            while (j < chars.length) {
              const c = chars[j];
              if (c === "\\") {
                j += 2;
                continue;
              }
              if (c === "[") inClass = true;
              else if (c === "]") inClass = false;
              else if (c === "/" && !inClass) {
                closed = true;
                break;
              }
              j += 1;
            }
            if (!closed) return null;
            i = j + 1;
            prev = "/";
            word = "";
            continue;
          }
          // A division, and only when the next character makes it one.
          if (!(next !== undefined && (/\s/.test(next) || next === "="))) return null;
        }
        if (/[A-Za-z0-9_$]/.test(ch)) word += ch;
        else if (!/\s/.test(ch)) word = "";
        if (!/\s/.test(ch)) prev = ch;
      }
      i += 1;
    }
    if (mode === "single" || mode === "double") return null;
    end.push(mode === "code" && interp.length === 0);
  }
  return { start, end };
}

/** Python: `#` comments, single- and triple-quoted strings, line continuations. */
function scanPy(text: string): { start: boolean[]; end: boolean[] } | null {
  const start: boolean[] = [];
  const end: boolean[] = [];
  let mode: { kind: "code" } | { kind: "one"; q: string } | { kind: "triple"; q: string } = { kind: "code" };
  for (const line of text.split("\n")) {
    start.push(mode.kind === "code");
    const chars = [...line];
    let i = 0;
    while (i < chars.length) {
      const ch = chars[i];
      if (mode.kind === "code") {
        if (ch === "#") break;
        if (ch === "'" || ch === '"') {
          if (chars[i + 1] === ch && chars[i + 2] === ch) {
            mode = { kind: "triple", q: ch };
            i += 3;
            continue;
          }
          mode = { kind: "one", q: ch };
        }
      } else if (mode.kind === "one") {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === mode.q) mode = { kind: "code" };
      } else {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === mode.q && chars[i + 1] === mode.q && chars[i + 2] === mode.q) {
          mode = { kind: "code" };
          i += 3;
          continue;
        }
      }
      i += 1;
    }
    // A single-quoted string continues across the newline only behind a backslash.
    if (mode.kind === "one" && !line.replace(/\s+$/, "").endsWith("\\")) return null;
    end.push(mode.kind === "code");
  }
  return { start, end };
}

/** Go: comments, interpreted strings, rune literals and raw strings. */
function scanGo(text: string): { start: boolean[]; end: boolean[] } | null {
  const start: boolean[] = [];
  const end: boolean[] = [];
  let mode: "code" | "quoted" | "rune" | "raw" | "block" = "code";
  for (const line of text.split("\n")) {
    start.push(mode === "code");
    const chars = [...line];
    let i = 0;
    while (i < chars.length) {
      const ch = chars[i];
      const next = chars[i + 1];
      if (mode === "block") {
        if (ch === "*" && next === "/") {
          mode = "code";
          i += 2;
          continue;
        }
      } else if (mode === "quoted" || mode === "rune") {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if ((mode === "quoted" && ch === '"') || (mode === "rune" && ch === "'")) mode = "code";
      } else if (mode === "raw") {
        if (ch === "`") mode = "code";
      } else {
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") {
          mode = "block";
          i += 2;
          continue;
        }
        if (ch === '"') mode = "quoted";
        else if (ch === "'") mode = "rune";
        else if (ch === "`") mode = "raw";
      }
      i += 1;
    }
    // A rune or an interpreted string that runs past its line is not Go.
    if (mode === "quoted" || mode === "rune") return null;
    end.push(mode === "code");
  }
  return { start, end };
}

/** Rust: nested block comments, raw strings with hashes, char literals, lifetimes. */
function scanRs(text: string): { start: boolean[]; end: boolean[] } | null {
  type M = { kind: "code" } | { kind: "quoted" } | { kind: "char" } | { kind: "raw"; hashes: number } | { kind: "block"; depth: number };
  const start: boolean[] = [];
  const end: boolean[] = [];
  let mode: M = { kind: "code" };
  for (const line of text.split("\n")) {
    start.push(mode.kind === "code");
    const chars = [...line];
    let i = 0;
    while (i < chars.length) {
      const ch = chars[i];
      const next = chars[i + 1];
      if (mode.kind === "block") {
        if (ch === "/" && next === "*") {
          mode = { kind: "block", depth: mode.depth + 1 };
          i += 2;
          continue;
        }
        if (ch === "*" && next === "/") {
          mode = mode.depth <= 1 ? { kind: "code" } : { kind: "block", depth: mode.depth - 1 };
          i += 2;
          continue;
        }
      } else if (mode.kind === "quoted") {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === '"') mode = { kind: "code" };
      } else if (mode.kind === "char") {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "'") mode = { kind: "code" };
      } else if (mode.kind === "raw") {
        const hashes = mode.hashes;
        const closes = ch === '"' && (hashes === 0 || chars.slice(i + 1, i + 1 + hashes).every((c) => c === "#") && chars.length >= i + 1 + hashes);
        if (closes) {
          mode = { kind: "code" };
          i += 1 + hashes;
          continue;
        }
      } else {
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") {
          mode = { kind: "block", depth: 1 };
          i += 2;
          continue;
        }
        if (ch === "r" || ch === "b") {
          let j = i + 1;
          if (ch === "b" && chars[j] === "r") j += 1;
          if (ch === "r" || (ch === "b" && chars[i + 1] === "r")) {
            let hashes = 0;
            while (chars[j + hashes] === "#") hashes += 1;
            if (chars[j + hashes] === '"') {
              const beforeOk = i === 0 || !/[A-Za-z0-9_]/.test(chars[i - 1]);
              if (beforeOk) {
                mode = { kind: "raw", hashes };
                i = j + hashes + 1;
                continue;
              }
            }
          }
        }
        if (ch === '"') mode = { kind: "quoted" };
        else if (ch === "'") {
          let j = i + 1;
          let closes = false;
          while (j < chars.length) {
            if (chars[j] === "\\") {
              j += 2;
              continue;
            }
            if (chars[j] === "'") {
              closes = true;
              break;
            }
            j += 1;
          }
          if (closes) mode = { kind: "char" };
          else if (chars[i + 1] !== undefined && /[A-Za-z_]/.test(chars[i + 1])) {
            // A lifetime: skip its identifier and stay in code.
            i += 1;
            while (chars[i] !== undefined && /[A-Za-z0-9_]/.test(chars[i])) i += 1;
            continue;
          } else return null;
        }
      }
      i += 1;
    }
    if (mode.kind === "char") return null;
    end.push(mode.kind === "code");
  }
  return { start, end };
}

/**
 * The first boundary a blank line can go in, and the proof that it changes no token.
 *
 * Returns a reason rather than a site when no boundary exists: a file with one
 * top-level statement has no insertion point, and a file whose scan came back
 * uncertain is not editable for the same reason. The caller records it and the clause
 * falls back to its other terms - it does not read as a suite that survived the
 * control.
 */
/**
 * Exported to be unit-tested in isolation, and for nothing else, on the same reasoning
 * as `controlCodeState`: the boundary rules are a separate safety property from the
 * literal scan - a decorator and its def are both in code state and only the site rule
 * knows they must stay attached - and a test that reached this through a whole verdict
 * could not say which of the two declined the edit.
 */
export function controlEditSite(
  dir: string,
  files: string[],
  prefer: string[]
): { file: string; line: number } | { reason: string } {
  const order = [...new Set([...prefer, ...files])].filter((f) => controlLang(f) !== null);
  if (order.length === 0) return { reason: "no source file in a language this control can edit" };
  let uncertain = 0;
  for (const file of order) {
    const lang = controlLang(file);
    if (lang === null) continue;
    let text: string;
    try {
      text = readFileSync(join(dir, file), "utf-8");
    } catch {
      continue;
    }
    const state = controlCodeState(text, lang);
    if (state === null) {
      uncertain += 1;
      continue;
    }
    const lines = text.split("\n");
    for (let i = 0; i + 1 < lines.length; i++) {
      if (!lines[i].trim() || !lines[i + 1].trim()) continue;
      // Two adjacent statements, at the same indentation, with no blank line already
      // between them. Top level is not required and was the wrong rule: ordinary
      // formatted code puts a blank line between top-level functions, so a top-level-only
      // boundary exists in almost no real file and the probe could never fire. A blank
      // line between two statements is insignificant at any depth, and a formatter
      // accepts one there - which is what makes it the control.
      const indentOf = (l: string) => l.length - l.replace(/^\s+/, "").length;
      if (indentOf(lines[i]) !== indentOf(lines[i + 1])) continue;
      if (!controlEndsStatement(lines[i])) continue;
      if (CONTROL_CONTINUATION.test(lines[i + 1].trim())) continue;
      // A decorator must stay attached to the definition it decorates: a blank line
      // between them is a SyntaxError in Python, so the edit would break the file and
      // every decorated suite would be refused as byte-watching. The line above ending
      // a statement is not enough to see this, because a decorator call ends in `)`.
      if (lang === "py" && lines[i].trimStart().startsWith("@")) continue;
      if (!state.end[i] || !state.start[i + 1]) continue;
      if (!lines.slice(0, i + 1).some((l) => l.trim().length > 0)) continue;
      const edited = [...lines.slice(0, i + 1), "", ...lines.slice(i + 1)].join("\n");
      // The token check: the same non-whitespace bytes in the same order. It is not
      // the safety property - a blank line inside a template literal leaves every
      // non-whitespace byte in place and changes the string - so it only proves that
      // nothing but whitespace moved. The code-state scan above is what keeps the
      // edit out of a literal.
      if (edited.replace(/\s/g, "") !== text.replace(/\s/g, "")) continue;
      return { file, line: i };
    }
  }
  if (uncertain > 0) {
    return {
      reason: `no boundary in a source file this control can edit; ${uncertain} file(s) held a literal form the scan cannot classify, so no edit was made`,
    };
  }
  return { reason: "no two adjacent statements at the same indentation in any source file this control can edit" };
}

interface Mutant {
  file: string;
  line: number;
  after: string;
}

interface MutationGroupEvidence {
  /** Tree-relative package directory, "." for the root. */
  key: string;
  /** Which command ran that package's suite. */
  label: string;
  attempted: number;
  killed: number;
  /** The unmutated suite's own wall clock, in milliseconds. */
  baselineMs: number;
  /** Milliseconds this package was allowed to spend. */
  budgetMs: number;
  /** Set when this package's suite could not be used, and why. */
  refused?: string;
}

interface MutationEvidence {
  attempted: number;
  killed: number;
  survivors: string[];
  /** One entry per package the sample visited, in the order it visited them. */
  groups: MutationGroupEvidence[];
  /**
   * What the control edit did, which is the only thing that says whether the kills
   * above are about behaviour. Set once per tree, on the first usable package.
   */
  control?: ControlEvidence;
  /** The unmutated suite's own wall clock, in milliseconds. */
  baselineMs: number;
  /** Set when no package's suite could be used at all. */
  tooSlow?: string;
  /** Set when the sample stopped on the budget before it had enough mutants. */
  exhausted?: boolean;
  /**
   * Callables the sample could draw from, and callables the tree has.
   *
   * "2 of 6 mutants killed" reads as "the logic is proven" when the suite touches
   * two functions out of forty. The fraction is stated in the detail instead of
   * being turned into a threshold: code_substance refuses work that does nothing,
   * and test_substance owns coverage.
   */
  exercisedCallables?: number;
  treeCallables?: number;
}

/** One deterministic mutation of a line of code, or null when it holds nothing mutable. */
function mutateLine(line: string): string | null {
  const num = line.match(/\b(\d+(?:\.\d+)?)\b/);
  if (num && num.index !== undefined) {
    const value = Number(num[1]);
    const next = Number.isInteger(value) ? String(value + 1) : String(value + 0.5);
    return line.slice(0, num.index) + next + line.slice(num.index + num[1].length);
  }
  const cmp = line.match(/===|!==|==|!=|>=|<=|>|</);
  if (cmp && cmp.index !== undefined) {
    const flip: Record<string, string> = {
      "===": "!==", "!==": "===", "==": "!=", "!=": "==", ">=": "<", "<=": ">", ">": "<=", "<": ">=",
    };
    const to = flip[cmp[0]];
    if (to) return line.slice(0, cmp.index) + to + line.slice(cmp.index + cmp[0].length);
  }
  return null;
}

/** The name a definition line binds, when it binds one. */
function callableName(line: string): string | null {
  const fn = line.match(/(?:function\s*\*?|fn|func|def)\s+([A-Za-z_$][\w$]*)/);
  if (fn) return fn[1];
  const bound = line.match(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/);
  if (bound) return bound[1];
  const method = line.match(/^(?:(?:public|private|protected|internal|static|async|readonly|override|final|virtual|abstract|external|pure|view|payable|constructor|operator|get|set)\s+)*(?:[A-Za-z_$][\w$<>\[\],.?]*\s+)?([A-Za-z_$][\w$]*)\s*\(/);
  return method ? method[1] : null;
}

/** The nearest definition above a body line, and the name it binds. */
function ownerOf(lines: string[], index: number, file: string): string | null {
  for (let i = index; i >= 0; i--) {
    if (isCallableStart(lines[i], file)) return callableName(lines[i]);
  }
  return null;
}

/**
 * Where a sample may land, and which suite proves it.
 *
 * A sample is only evidence if it lands on code the suite is about. Two things
 * decide that, and both are structural rather than textual:
 *
 *  - a candidate file is one a test file imports by resolved path, not one whose
 *    function names happen to appear in a test. Name matching found
 *    `agents/scripts/demo.ts` in this repository because a test mentions a symbol
 *    with the same name, and nothing the declared command runs ever touches it.
 *  - the suite that runs is the one belonging to the package the file is in, not
 *    the root command. A root script that covers two of three workspaces says
 *    nothing about the third, so mutating the third measures the wrong suite.
 *
 * A tree with no relative imports at all (Go, Python, Rust) has no import graph to
 * read, so it keeps the declared command and the whole tree, which is how those
 * ecosystems' own test commands work.
 */
function importSpecifiers(text: string): string[] {
  const out: string[] = [];
  for (const re of [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s+["']([^"']+)["']/g,
  ]) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) out.push(match[1]);
  }
  return out;
}

/** A relative import resolved to a tree-relative file, or null. */
function resolveImport(fromFile: string, spec: string, known: Set<string>): string | null {
  if (!spec.startsWith(".")) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromFile), spec));
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    base.replace(/\.js$/, ".mts"),
    base.replace(/\.mjs$/, ".mts"),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}/index.ts`,
    `${base}/index.js`,
  ];
  for (const candidate of candidates) if (known.has(candidate)) return candidate;
  return null;
}

/** The tree-relative directory of the nearest package.json above a file. */
function nearestPackage(dir: string, file: string): string {
  let current = posix.dirname(file);
  for (;;) {
    if (current === "." || current === "" || current === "/") return ".";
    if (existsSync(join(dir, current, "package.json"))) return current;
    const parent = posix.dirname(current);
    if (parent === current) return ".";
    current = parent;
  }
}

interface MutationGroup {
  key: string;
  command: Command;
  label: string;
  mutants: Mutant[];
}

/** The command that runs one package's own suite, and a label naming it. */
function packageCommand(dir: string, pkg: string, fallback: Command): { command: Command; label: string } {
  const name = pkg === "." ? "root" : pkg;
  try {
    const declared = JSON.parse(readFileSync(join(dir, pkg, "package.json"), "utf-8"));
    const script = declared?.scripts?.test;
    if (typeof script === "string" && script.trim() !== "") {
      // The sandbox starts from an empty environment, and its PATH is the system
      // one: on a CI runner node is under /opt or $HOME, which is bound read-only
      // but is not on PATH. npm itself is resolved to an absolute path, and the
      // node that runs the scripts npm spawns has to be on PATH, or `npm test`
      // dies in two seconds and reads as a suite that does not pass.
      const nodeDir = dirname(whichBinary("node") ?? process.execPath);
      const basePath = fallback.env?.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
      return {
        command: {
          cmd: whichBinary("npm") ?? "npm",
          args: ["test"],
          cwd: join(dir, pkg),
          // The whole tree is bound, not just the package: a workspace hoists
          // node_modules to the repository root, so binding mcp/ alone hid viem
          // from mcp's build and hid tsc from cli's.
          binds: [dir],
          env: { ...(fallback.env ?? {}), PATH: `${nodeDir}:${basePath}` },
        },
        label: `${name}: npm test`,
      };
    }
  } catch {
    // No package.json here, or not JSON: the declared command stands.
  }
  return { command: fallback, label: `${name}: the declared test command` };
}

/** A package's own build command, or null when it declares none. */
function packageBuild(dir: string, pkg: string): Command | null {
  try {
    const declared = JSON.parse(readFileSync(join(dir, pkg, "package.json"), "utf-8"));
    const script = declared?.scripts?.build;
    if (typeof script !== "string" || script.trim() === "") return null;
    const nodeDir = dirname(whichBinary("node") ?? process.execPath);
    return {
      cmd: whichBinary("npm") ?? "npm",
      args: ["run", "build"],
      cwd: join(dir, pkg),
      binds: [dir],
      env: { PATH: `${nodeDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` },
    };
  } catch {
    return null;
  }
}

/**
 * The source files a test file imports by resolved path.
 *
 * Shared by the mutation sample and the public-surface measure: both ask what the
 * suite is about, and both must answer it the same way, or a file can count toward
 * one number and not the other.
 */
function importedSourceFiles(dir: string, files: string[], testFiles: string[]): Set<string> {
  const known = new Set(files);
  const testSet = new Set(testFiles);
  const imported = new Set<string>();
  for (const test of testFiles) {
    const text = readText(join(dir, test));
    if (text === null) continue;
    for (const spec of importSpecifiers(text)) {
      const target = resolveImport(test, spec, known);
      if (target !== null && !testSet.has(target)) imported.add(target);
    }
  }
  return imported;
}

/** Candidate mutants, grouped by the package whose suite would prove them. */
function mutationGroups(
  dir: string,
  files: string[],
  testFiles: string[],
  fallback: Command
): { groups: MutationGroup[]; exercisedCallables: number; treeCallables: number } {
  const imported = importedSourceFiles(dir, files, testFiles);
  let exercisedCallables = 0;
  let treeCallables = 0;
  // What the suite exercises is the callables it names, not every callable in a
  // file it imports: a test that imports two functions from a module of forty has
  // exercised two. Counting the file would report forty and hide exactly the thin
  // suite this line exists to state.
  const testText = testFiles.map((t) => readText(join(dir, t)) ?? "").join("\n");
  // Counted by name, not by file: a suite that imports two functions from a module
  // of forty has exercised two, and an import that does not resolve must not make
  // the gate claim the whole tree. Counting callables rather than lines keeps the
  // denominator a number of functions, which is what a reader expects.
  for (const file of files) {
    const content = readText(join(dir, file));
    if (content === null) continue;
    const names = callableNames(content, file);
    treeCallables += names.length;
    for (const name of names) {
      const word = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      if (word.test(testText)) exercisedCallables += 1;
    }
  }
  const groups = new Map<string, MutationGroup>();
  for (const file of files) {
    const content = readText(join(dir, file));
    if (content === null) continue;
    const lines = content.split("\n");
    const scan = callableScan(content, file);
    // The definition line is a candidate too: a one-line arrow body has no
    // separate body line, and a tree built from forty of them had nothing to
    // sample at all until this line was included.
    const candidates = Array.from(new Set([...scan.starts, ...scan.bodies])).sort((a, b) => a - b);
    const sites: Mutant[] = [];
    for (const index of candidates) {
      const line = lines[index];
      if (!isCodeLine(line)) continue;
      const after = mutateLine(line);
      if (after === null || after === line) continue;
      sites.push({ file, line: index, after });
    }
    if (sites.length === 0) continue;
    // No import graph to read means the ecosystem's own command covers the tree.
    if (imported.size > 0 && !imported.has(file)) continue;
    const pkg = imported.size > 0 ? nearestPackage(dir, file) : ".";
    const existing = groups.get(pkg);
    if (existing) existing.mutants.push(...sites);
    else {
      // The root package is the one the plan already ran, and its command is the
      // one the suite gate proved. Only a nested package needs a command derived
      // from its own package.json.
      const { command, label } =
        pkg === "."
          ? { command: fallback, label: "root: the declared test command" }
          : packageCommand(dir, pkg, fallback);
      groups.set(pkg, { key: pkg, command, label, mutants: sites });
    }
  }
  // The package with the most candidates first: it is the one most likely to be
  // where the deliverable's logic actually is.
  return {
    groups: Array.from(groups.values())
      .sort((a, b) => b.mutants.length - a.mutants.length || a.key.localeCompare(b.key))
      .slice(0, MUTATION_PACKAGES),
    exercisedCallables,
    treeCallables,
  };
}

/**
 * How much of the small-tree claim rests on execution rather than on text.
 *
 * A line count inside a function body is still text: twenty-one assignments and a
 * `return input` reads the same as twenty-one lines of a parser. The only cheap
 * evidence that the suite proves the logic is to break the logic and see the
 * suite notice, so callable bodies are mutated and the package's own suite is run
 * against the mutated tree. A test that only mentions the module - an import that
 * is never used - lets every mutant live, which is exactly the shape an
 * import-string coupling check passed.
 *
 * The baseline comes first, per package: without it a timeout says nothing about
 * the mutant, only about the suite. A suite that sleeps eleven seconds made every
 * mutant look killed and handed the hollow tree its strongest evidence.
 */
/**
 * A mutant must not be able to load code compiled from the unmutated file.
 *
 * Python keys its bytecode cache on the source's size and whole-second mtime, and
 * a line mutation keeps the length: `return x + 1` becomes `return x - 1`, same
 * size. When the write lands in the second the cache was built for, the interpreter
 * runs the cached copy, the suite passes, and the mutant is recorded as a survivor.
 * That is a false negative against the tree - a suite that would have caught the
 * mutation is reported as one that did not - and it is invisible in the detail,
 * which showed the sample landing on exactly the functions the tests assert on.
 *
 * The cache beside the mutated file is dropped, and the file's mtime is moved
 * forward so a cache anywhere else that recorded the old second cannot match.
 */
function invalidateBytecode(dir: string, file: string) {
  const path = join(dir, file);
  try {
    rmSync(join(dirname(path), "__pycache__"), { recursive: true, force: true });
  } catch {
    // A read-only or already-absent cache directory is not a reason to skip the
    // run: the mtime below invalidates it anyway.
  }
  const ahead = Math.floor(Date.now() / 1000) + 2;
  try {
    utimesSync(path, ahead, ahead);
  } catch {
    // Nothing to do: the file was just written, so its mtime is already new.
  }
}

async function mutationEvidence(
  dir: string,
  command: Command,
  files: string[],
  testFiles: string[]
): Promise<MutationEvidence> {
  const { groups, exercisedCallables, treeCallables } = mutationGroups(dir, files, testFiles, command);
  const evidence: MutationEvidence = {
    exercisedCallables,
    treeCallables,
    attempted: 0,
    killed: 0,
    survivors: [],
    groups: [],
    baselineMs: 0,
  };
  const started = Date.now();
  for (const group of groups) {
    if (evidence.killed >= MUTATION_REQUIRED) break;
    if (Date.now() - started > MUTATION_BUDGET_MS) {
      evidence.exhausted = true;
      break;
    }
    const record: MutationGroupEvidence = {
      key: group.key,
      label: group.label,
      attempted: 0,
      killed: 0,
      baselineMs: 0,
      budgetMs: PER_PACKAGE_BUDGET_MS,
    };
    evidence.groups.push(record);
    const baselineStart = Date.now();
    let baseline = await runInSandbox({ ...group.command }, SLOW_SUITE_MS, true);
    // One clean re-run before a baseline failure is believed. The same command
    // passed the suite gate moments earlier, so a first failure is at least as
    // likely to be the environment as the tree, and a retry that passes scores the
    // sample normally. Only a second failure is evidence, and it is reported as a
    // refusal that fails the gate by name - never as a pass.
    if (!baseline.ok && !baseline.timedOut) {
      baseline = await runInSandbox({ ...group.command }, SLOW_SUITE_MS, true);
    }
    record.baselineMs = Date.now() - baselineStart;
    evidence.baselineMs = Math.max(evidence.baselineMs, record.baselineMs);
    if (baseline.timedOut || record.baselineMs > SLOW_SUITE_MS) {
      record.refused = `its suite did not finish inside the ${Math.round(SLOW_SUITE_MS / 1000)}s a mutable suite may take`;
      continue;
    }
    if (!baseline.ok) {
      // Quote what it said. A refusal that only says "does not pass" hides the
      // difference between a suite that fails and a suite that never started, and
      // that difference has cost two CI runs already.
      const said = `${baseline.stdout}\n${baseline.stderr}`;
      const line = firstFailure(said) ?? "it printed no failure";
      // No classification of the output: matching a transcript for ENOENT reported a
      // normal assertion as a verifier failure, and a message that blames the verifier
      // for a tree's flaky test is worse than no message. The probe runs the step the
      // way the suite gate ran it, so the pipe is not a reason to misread this.
      record.refused = `its suite does not pass on the unmutated tree: ${line.slice(0, 160)}`;
      continue;
    }
    // The control edit, once per tree, on the first package whose suite could be
    // used. A kill here is not a mutant caught: it is the suite failing on an edit
    // that changed no token, which means its kills are a byte comparison. The run
    // gets the same retry the baseline gets, because a first failure is at least as
    // likely to be the environment as the tree, and only a second failure is
    // evidence.
    if (evidence.control === undefined) {
      const site = controlEditSite(
        dir,
        files,
        group.mutants.map((m) => m.file)
      );
      if ("reason" in site) {
        evidence.control = { state: "no_insertion_point", detail: site.reason };
      } else {
        const path = join(dir, site.file);
        let original: string | null = null;
        try {
          original = readFileSync(path, "utf-8");
        } catch {
          original = null;
        }
        if (original === null) {
          evidence.control = { state: "no_insertion_point", detail: `could not read ${site.file}` };
        } else {
          const lines = original.split("\n");
          const edited = [...lines.slice(0, site.line + 1), "", ...lines.slice(site.line + 1)].join("\n");
          writeFileSync(path, edited);
          invalidateBytecode(dir, site.file);
          let said = "";
          let failed = false;
          try {
            for (let attempt = 0; attempt < 2; attempt++) {
              const run = await runInSandbox({ ...group.command }, Math.max(MUTANT_TIMEOUT_MIN_MS, record.baselineMs * 3), true);
              if (run.ok) {
                failed = false;
                break;
              }
              failed = true;
              said = firstFailure(`${run.stdout}\n${run.stderr}`) ?? "it exited non-zero and printed no failure line";
              if (run.timedOut) break;
            }
          } finally {
            writeFileSync(path, original);
            invalidateBytecode(dir, site.file);
          }
          evidence.control = failed
            ? { state: "killed", file: site.file, line: site.line, detail: said.slice(0, 160) }
            : { state: "survived", file: site.file, line: site.line };
        }
      }
    }
    const mutantTimeout = Math.max(MUTANT_TIMEOUT_MIN_MS, record.baselineMs * 3);
    const groupStarted = Date.now();
    // The mutant is written into the tree itself and put back afterwards. A copy
    // is not the tree the suite passed on: a copied venv, workspace link or
    // lockfile fails for reasons that have nothing to do with the mutant, and
    // every mutant then reads as killed.
    for (const mutant of group.mutants) {
      if (evidence.killed >= MUTATION_REQUIRED) break;
      if (Date.now() - groupStarted > PER_PACKAGE_BUDGET_MS) {
        evidence.exhausted = true;
        break;
      }
      if (evidence.attempted >= MUTATION_ATTEMPTS) break;
      const path = join(dir, mutant.file);
      const original = readFileSync(path, "utf-8");
      const lines = original.split("\n");
      if (mutant.line >= lines.length) continue;
      lines[mutant.line] = mutant.after;
      writeFileSync(path, lines.join("\n"));
      invalidateBytecode(dir, mutant.file);
      try {
        const remaining = Math.max(1_000, PER_PACKAGE_BUDGET_MS - (Date.now() - groupStarted));
        const run = await runInSandbox(
          { ...group.command },
          Math.min(mutantTimeout, remaining),
          true
        );
        if (run.timedOut) {
          // A hang is not a mutant caught. A suite that never finishes has not
          // noticed the mutation, so the sample is neutral rather than a kill - a
          // script that sleeps would otherwise read as killing every mutant.
          continue;
        }
        // A mutant that dies at module load is stillborn, not killed: the suite never
        // ran a test, so it noticed nothing. Read from the events the run emitted
        // rather than from its text: no case events at all is the definition.
        const mutantToken = group.command.env?.COVENANT_EVIDENCE_TOKEN;
        const events = mutantToken ? parseEvidence(run.evidence ?? "", mutantToken).cases : [];
        if (!run.ok && mutantToken && events.length === 0) {
          // Stillborn: it died at module load, so no test ran and nothing was noticed.
          continue;
        }
        evidence.attempted += 1;
        record.attempted += 1;
        // A kill is a failing case event whose id names a test file. An exit code is
        // not evidence that a test ran: a hash guard exits 1, a hang times out, and an
        // import-only suite exits 0 - none of them reports a failing test.
        // Where the run emits no case events at all there is no event stream to read -
        // a Go, C, pytest or npm suite prints its own summary and the verifier counts
        // it elsewhere - so those arms keep the exit code as their criterion. The
        // event rule is for the arms where we own the reporter.
        const caught = !mutantToken ? !run.ok : events.some((c) => {
          if (c.status !== "fail") return false;
          const at = c.id.indexOf("::");
          // A reporter we supply may name the test alone (node:test does), so an id
          // with no file part is a failing test; an id that does name a file has to
          // name one of the tree's own test files.
          if (at === -1) return c.id.length > 0;
          const file = c.id.slice(0, at).replace(/^\.\//, "");
          return testFiles.includes(file);
        });
        if (caught) {
          evidence.killed += 1;
          record.killed += 1;
        } else {
          evidence.survivors.push(`${mutant.file}:${mutant.line + 1}`);
        }
      } finally {
        writeFileSync(path, original);
      }
    }
  }
  // Put the artefacts back. A package's suite usually builds first, so a mutant
  // run leaves a dist/ compiled from mutated source, and restoring the source
  // does not rebuild it: the tree would be left with a binary that does not match
  // its own code, which is how the CLI proof failed after its verifier section
  // passed. The build runs once per package that declares one.
  for (const group of evidence.groups) {
    if (group.refused !== undefined) continue;
    const build = packageBuild(dir, group.key);
    if (build === null) continue;
    await runInSandbox(build, BUILD_TIMEOUT_MS);
  }

  const usable = evidence.groups.some((g) => g.refused === undefined);
  if (!usable && evidence.groups.length > 0) {
    evidence.tooSlow = `no package's suite could be used: ${evidence.groups
      .map((g) => `${g.key} ${g.refused}`)
      .join("; ")}`;
  }
  return evidence;
}

/**
 * The shapes a definition takes, as one list both counters read.
 *
 * These are the four shapes the name counter reads: `function NAME (`, a lambda
 * bound to a name, `modifier* NAME(...) {`, and the typed shape. They live here
 * rather than inside the counter because the logic-line scan reads this same list
 * through `definitionName`: a shape only the counter knows is a definition with
 * no start line to the scan, so its body lines are not logic and mutation has
 * nothing to draw from there. The typed shape was exactly that until now.
 *
 * The scan reads more than this list - the keyword shapes (`fn`, `func`) and a
 * wrapped parameter list are in CALLABLE_START and not here - because a Rust or
 * Go definition puts its return type after the parameter list, which the typed
 * shape cannot read. The relation is one-way on purpose: every shape the counter
 * reads is a callable start, and the extra shapes only ever add to the scan.
 */
/**
 * One shape, and whether the name it captures is a bare method name.
 *
 * The distinction decides which words can exclude it. A typed, function or arrow
 * shape captures an identifier, so the language's reserved words apply. The bare
 * `NAME(...) {` shape captures a method name, and in JavaScript and TypeScript a
 * property name may be any IdentifierName - `class B { do (t) {} catch (e) {} }`
 * runs - so no word is excluded there.
 */
type DefinitionShape = { pattern: RegExp; bare: boolean };

/**
 * What makes an argument list a call rather than a parameter list: a function
 * literal in it.
 *
 * `function (`, `function(`, `async function (` and `function* (` are the
 * anonymous forms, `function* main(` a named generator, and `=>` an arrow. The
 * `\b` after `function` is load-bearing: without it the word matches the head of
 * `functionName`, and `set (functionName) {` stops being the definition it is.
 */
const FUNCTION_LITERAL_IN_ARGS = /function\b\s*\*?\s*(?:[A-Za-z_$][\w$]*\s*)?\(|=>/;

/**
 * `NAME(...) {` - a method signature, unless its argument list holds a function
 * literal.
 *
 * `app.use(function (req, res, next) {` is a call whose last argument is a
 * function. `co(function* () {` is the same shape one token over - a call whose
 * last argument is a generator - and the lookahead used to read it as a
 * definition named `co` in both a .js and a .ts file.
 */
const BARE_METHOD_DEFINITION = new RegExp(
  String.raw`^\s*(?:public|private|protected|static|async|readonly|\s)*([A-Za-z_$][\w$]*)\s*\(` +
    `(?![^)]*(?:${FUNCTION_LITERAL_IN_ARGS.source}))` +
    String.raw`[^)]*\)\s*\{`
);

const DEFINITION_SHAPES: readonly DefinitionShape[] = [
  { pattern: /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/, bare: false },
  { pattern: /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/, bare: false },
  { pattern: BARE_METHOD_DEFINITION, bare: true },
  { pattern: TYPED_DEFINITION, bare: false },
];

/** Python's one definition shape: its blocks are indented, so no brace shape applies. */
const PY_DEFINITION: DefinitionShape = {
  pattern: /^\s*(?:async\s+)?def\s+([A-Za-z_$][\w$]*)\s*\(/,
  bare: false,
};

/** The shapes a file of this language may define, by its extension. */
function definitionShapes(ext: string): readonly DefinitionShape[] {
  return ext === ".py" ? [PY_DEFINITION] : DEFINITION_SHAPES;
}

/**
 * The words that cannot name a typed, function or arrow definition, per
 * language.
 *
 * A shape that captures one has read a keyword as a name, which is what
 * `html: function () {` produces: the typed shape sees `html:` as a type and the
 * keyword as the name.
 *
 * The rule is reservedness, and that is the line this table is drawn on: a word
 * is listed for a language only when that language cannot use it as an
 * identifier, so excluding it can never hide a definition. That is the same rule
 * the control-flow table above is drawn on, and it is why the list is per
 * language rather than one list for all of them. A union is wrong in both
 * directions. `public void async (int x) {` is a C# method, because `async` is
 * contextual there, and `fun override (x: Int) {` is a Kotlin function, because
 * `override` is a soft keyword; the union this replaced excluded both and hid two
 * definitions the languages allow. In the other direction `function` is an
 * ordinary method name in Java and in C#, and only the languages that reserve it
 * list it.
 *
 * An extension with no entry excludes nothing, which is the safe direction: a
 * word read as a name is a wrong denominator in a sentence, while a wrong
 * exclusion hides a definition. Ruby and PHP get nothing, for different reasons:
 * PHP 7 reserves nothing this reads as a name - `public function delete ($id) {`
 * is one of the commonest methods in a PHP tree - and Ruby parses a reserved word
 * as a method name, so `def class; end` defines `class`.
 *
 * JavaScript lists only the words a sloppy script reserves as well as a module:
 * `let`, `package`, `public`, `private`, `protected`, `static`, `implements` and
 * `interface` are strict-mode words, and `function public() {}` is a legal
 * function in a sloppy script.
 *
 * That is a trade, and it is deliberate. `function public () {` is a SyntaxError in
 * a strict file and in an ES module, so the counter reads a name in a line that
 * cannot exist there and the count is one too high. A line that cannot exist costs
 * a sentence; listing the strict-mode words would hide the definitions a sloppy
 * script may write, and that costs a definition. The over-count is the side this
 * table takes.
 *
 * `default` is in the list for the rule above rather than as an exception to it:
 * it is reserved in a sloppy script too. It was missing, and the gap was not
 * theoretical. The scan's wrapped signature shape reads a line ending at `(` as
 * `TYPE NAME (` when a word sits before the name, so `export default (` read
 * `export` as a type and `default` as the name and counted a callable start that
 * the counter - which has no shape for the line - refused. `export default` takes
 * an expression, so the `(` there opens a parenthesised expression, never a
 * parameter list, and no definition is at that line in any reading.
 *
 * The bare shape counts: `default (t) {` names and starts, because a line that
 * opens with the name routes it to the method position. And so does the accessor
 * shape: `get default () {` is a getter named `default`, judged as a property name
 * rather than as an identifier behind a return type. That used to be refused here
 * and in the counter alike - `get class () {` and `get delete () {` with it - and
 * the two agreeing on a definition that exists is not agreement worth having. The
 * reserved list still answers for the identifier position, which is the one it was
 * drawn for: `export default (` and `const class = 1` are refused there.
 */
const JS_RESERVED_NAMES: readonly string[] = [
  "function",
  "class",
  "const",
  "var",
  "delete",
  "typeof",
  "instanceof",
  "import",
  "export",
  "extends",
  "default",
];

/**
 * C's reserved words `const`, `static`, `volatile`, `inline`, `register`, `auto`,
 * `signed` and `unsigned` cannot name a definition, so listing each one excludes
 * nothing C allows. `int volatile (int x) {` is counted as a definition named
 * `volatile` unless the per-language C list includes it. This list applies only to
 * `.c`; C++ and other extensions keep their own reserved words.
 */
const C_RESERVED_NAMES: readonly string[] = [
  "const",
  "static",
  "volatile",
  "inline",
  "register",
  "auto",
  "signed",
  "unsigned",
];

/**
 * C++ adds the class words. `final` and `override` are contextual identifiers
 * there - `void override (int x) {` is a method - so neither is listed, and
 * neither is `interface`, which is not a standard keyword.
 */
const CPP_RESERVED_NAMES: readonly string[] = [
  "const",
  "static",
  "class",
  "delete",
  "public",
  "private",
  "protected",
  // C++ inherits C's reserved words, so these cannot name a definition there
  // either. `final` and `override` stay out: both are contextual identifiers.
  "volatile",
  "inline",
  "register",
  "auto",
  "signed",
  "unsigned",
];

const RESERVED_NAMES: Record<string, readonly string[]> = {
  ".js": JS_RESERVED_NAMES,
  ".mjs": JS_RESERVED_NAMES,
  ".cjs": JS_RESERVED_NAMES,
  ".jsx": JS_RESERVED_NAMES,
  ".ts": JS_RESERVED_NAMES,
  ".tsx": JS_RESERVED_NAMES,
  ".mts": JS_RESERVED_NAMES,
  ".cts": JS_RESERVED_NAMES,
  // The C family, by extension rather than by language: every extension that is
  // compiled as C or C++ gets that language's list, and an extension with no
  // entry gets none rather than inheriting C's rule. Objective-C is a superset of
  // C, so its two extensions take the C list; `int volatile (int x) {` in a `.m`
  // file used to be counted because nothing answered for it.
  ".c": C_RESERVED_NAMES,
  ".h": CPP_RESERVED_NAMES,
  ".hpp": CPP_RESERVED_NAMES,
  ".hh": CPP_RESERVED_NAMES,
  ".hxx": CPP_RESERVED_NAMES,
  ".cpp": CPP_RESERVED_NAMES,
  ".cc": CPP_RESERVED_NAMES,
  ".cxx": CPP_RESERVED_NAMES,
  ".c++": CPP_RESERVED_NAMES,
  ".m": C_RESERVED_NAMES,
  ".mm": CPP_RESERVED_NAMES,
  ".java": [
    "class",
    "const",
    "import",
    "package",
    "extends",
    "implements",
    "interface",
    "public",
    "private",
    "protected",
    "static",
    "final",
    "instanceof",
  ],
  // `override` and `final` are modifier keywords and `public`, `private` and
  // `protected` are too: all five are identifiers outside the modifier position.
  // `typeof` is reserved outright.
  // Kotlin reserves none of the C-family words: `fun typeof (x: Int) {` and
  // `fun new (b: Int) {` are both legal, so neither is listed.
  ".kt": ["package", "import", "class", "interface", "var"],
  ".cs": [
    "class",
    "const",
    "interface",
    "public",
    "private",
    "protected",
    "static",
    "readonly",
    "override",
    "typeof",
  ],
  ".go": ["func", "package", "import", "interface", "const", "var"],
  ".rs": ["fn", "const", "let", "static", "async", "final", "override", "typeof"],
  ".py": ["def", "class", "import", "async"],
  ".sol": [
    "function",
    "delete",
    "import",
    "interface",
    "public",
    "private",
    "override",
    "final",
    "implements",
    "let",
    "static",
    "typeof",
    "var",
  ],
  ".rb": [],
  ".php": [],
};

/** The reserved words that cannot name a definition in this language. */
function reservedNames(ext: string): readonly string[] {
  return RESERVED_NAMES[ext] ?? [];
}

/**
 * Whether a word may be the name of a definition in this language.
 *
 * One decision, called from the counter and from the scan, because they had
 * drifted: the rule lived in four places and every change in this family needed a
 * fifth copy of it. `position` is the shape the name sits in - an identifier after
 * a return type or a keyword, or a bare method name - and it matters in exactly
 * one language family: a JavaScript property name may be any IdentifierName, so
 * `do (t) {` is a method there while `do` can never be an identifier.
 *
 * The answer is per extension with no fallback. An extension with no entry
 * excludes nothing, which is the over-count direction and therefore the safe one;
 * inheriting another language's rule is how `int volatile (int x) {` came to be
 * counted in Objective-C.
 */
function mayNameDefinition(word: string, ext: string, position: "identifier" | "method" | "leading"): boolean {
  // A word that opens a block is never a name, in any position.
  if ((CONTROL_FLOW[ext] ?? []).includes(word)) return false;
  // Then the position decides which table answers. The statement tables are about
  // the word a line opens with - `return`, `else`, `new` - and they are deliberately
  // broader than reservedness: `new` is listed for Kotlin to keep `new Runnable ()
  // {` out of the leading position, while `fun new (b: Int) {` is a legal Kotlin
  // function. The identifier position asks the reserved table instead, which is the
  // one drawn on reservedness.
  if (position === "leading") return !statementWords(ext).includes(word);
  if (position === "method") return !bareStatementWords(ext).includes(word);
  return !reservedNames(ext).includes(word);
}

/**
 * The languages whose definitions may be written through a dot: Kotlin extension
 * functions (`fun String.slug (x: Int) {`) and C# explicit interface
 * implementations (`void IDisposable.Dispose (int x) {`) both name a definition
 * with a dot in it, so the member-access rule must not apply there. An exemption
 * rather than an uppercase/lowercase guess, because a lowercase type name would
 * break that guess silently.
 */
const DOT_QUALIFIED_DEFINITION_EXTS = new Set([".kt", ".cs"]);



/** The extensions whose bare method names may be any IdentifierName. */
const JS_METHOD_NAME_EXTS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts"]);

/**
 * Whether an accessor keyword sits immediately before a captured name.
 *
 * `get default () {` is a getter named `default`. The typed shape reads it as a
 * return type `get` and a name `default`, and `default` is reserved as an
 * identifier, so the line was refused - in the counter and in the scan alike, which
 * is why the two agreed about a definition neither counted. A property name may be
 * any IdentifierName, which is the rule the bare shape already applies; the accessor
 * only hides which shape the line is. `get class () {` and `set delete (v) {` were
 * refused the same way.
 *
 * The keyword is the language's, not a guess: only in the JavaScript family is a word
 * before a name a property keyword - an accessor or a member modifier - so the check
 * is scoped to it. In every other language that word is a type or a modifier in front
 * of an identifier, and the identifier position is right there.
 *
 * The modifier list is the one the wrapped shape already strips, plus the two
 * accessor keywords: `static default () {` and `async default () {` are methods named
 * `default` in a class body, and they were refused for the same reason.
 */
const PROPERTY_KEYWORD_BEFORE_NAME =
  /(?:^|[^\w$.])(?:(?:get|set|public|private|protected|static|async|readonly|abstract|final|virtual|override|inline|extern|synchronized|native)\s+|\*\s*)$/;
function accessorBeforeName(matched: string, name: string, ext: string): boolean {
  if (!JS_METHOD_NAME_EXTS.has(ext)) return false;
  const at = matched.lastIndexOf(name);
  if (at <= 0) return false;
  return PROPERTY_KEYWORD_BEFORE_NAME.test(matched.slice(0, at));
}

/** The C and C++ extensions that reserve `co_yield`. */
const CPP_EXTS = new Set([".cpp", ".cc", ".cxx", ".c++", ".hpp", ".hxx", ".hh", ".h"]);

/**
 * The words that cannot name a bare method in this language.
 *
 * Empty for JavaScript and TypeScript, where a property name may be any
 * IdentifierName: those words are reserved as identifiers, which is not the shape
 * being excluded. Everywhere else the reserved words do apply to a method name,
 * with two corrections the review measured - C++ reserves `co_yield`, not
 * `yield`, so `co_yield (int x) {` is not a definition in a C++ file; and Kotlin
 * does not reserve `new`, so it has no business in this list even though no
 * valid Kotlin definition takes that shape.
 */
function bareStatementWords(ext: string): readonly string[] {
  if (JS_METHOD_NAME_EXTS.has(ext)) return [];
  const words = statementWords(ext).filter((word) => !(ext === ".kt" && word === "new"));
  return CPP_EXTS.has(ext) ? [...words, "co_yield"] : words;
}

/**
 * The name a line defines, by the shapes this language's files use.
 *
 * One decision, read by both counters: `callableNames` collects the name and
 * `isCallableStart` asks only whether there is one, so the two cannot disagree
 * about a line they both read. The guards are the counter's own, and each has a
 * failure behind it:
 *
 * - a control-flow line is not a definition (`while (value >= 1024) {`);
 * - a line that opens with a statement word in this language is not one, whatever
 *   shape it takes: the typed shape reads `else if (x) {` as a definition called
 *   `if`, and the bare `NAME(...) {` shape reads `yield (int x) {` as one called
 *   `yield`, which is a definition in C++ and a statement in Rust;
 * - and the name the typed shape captures is checked the same way, because the
 *   name sits past the first word and the leading-word check cannot see it.
 */
function definitionName(line: string, file: string): string | null {
  const ext = extname(file).toLowerCase();
  if (line === "" || isControlFlowLine(line, file)) return null;
  const leading = leadingWord(line);
  for (const shape of definitionShapes(ext)) {
    const match = line.match(shape.pattern);
    if (match === null) continue;
    // One rule, one place: the shape says which position the name sits in, and
    // `mayNameDefinition` answers whether the word may fill it. The leading word
    // and the captured name are checked the same way, because a shape that carries
    // a return type puts the name past the first word.
    // A shape that is not bare still names a property when an accessor keyword
    // precedes it: `get default () {` is a getter named `default`, and a property
    // name may be any IdentifierName. Without this the counter and the scan agreed
    // on refusing a definition that exists.
    const position = shape.bare || accessorBeforeName(match[0], match[1], ext) ? "method" : "identifier";
    // The bare shape's leading word *is* the method name, so it is judged as one;
    // every other shape opens with a modifier or a return type, where the reserved
    // list does not apply (`public new void Foo () {`).
    const leadingPosition = shape.bare ? "method" : "leading";
    if (leading !== null && !mayNameDefinition(leading, ext, leadingPosition)) return null;
    if (!mayNameDefinition(match[1], ext, position)) continue;
    // A name immediately preceded by `.` is a member access, not a definition:
    // `app.use(function (req, res, next) {` is a call. Kotlin extension functions
    // and C# explicit interface implementations name a definition with a dot in
    // it, so those two languages are exempt rather than guessed at by case.
    if (!shape.bare && !DOT_QUALIFIED_DEFINITION_EXTS.has(ext)) {
      const at = match[0].lastIndexOf(match[1]);
      if (at > 0 && match[0][at - 1] === ".") continue;
    }
    return match[1];
  }
  return null;
}

/**
 * The names a source file defines as callables, in source order.
 *
 * Exported for the tests: the counter is text-only, so the way to pin it is to
 * hand it a source file and read the names back.
 *
 * The `modifier* NAME(...) {` shape is the one that needs a guard: it matches a
 * control-flow line as readily as a method, so `while (value >= 1024) {` used to
 * be counted as a callable and the sentence beside the score said a package of
 * five functions offered six. The guard is CONTROL_FLOW, read by the file's
 * language, so a word that is a legal method name in that language - `match`,
 * `loop`, `foreach`, `when` - is still a callable there.
 *
 * This is the same guard the logic-line scan uses: callableScan calls
 * isCallableStart with the same file, so the two counters share one control-flow
 * rule. They used to not: the scan read a union of every language's words while
 * this one read the file's, and a JavaScript method named `match` was a callable
 * here and not a callable start there.
 *
 * They also share one shape rule, which they used to not: the scan read
 * CALLABLE_START, whose return-type pattern reads neither a leading annotation
 * nor a trailing qualifier, so `@Override public int size () {` and
 * `void foo () const {` were callables here and zero callable starts there - the
 * same defect as the word list, one layer down. Both now read DEFINITION_SHAPES
 * through `definitionName`, so a definition this function names is always a
 * callable start to the scan.
 */
export function callableNames(content: string, file: string): string[] {
  const names: string[] = [];
  for (const raw of content.split("\n")) {
    const name = definitionName(raw.trim(), file);
    if (name !== null) names.push(name);
  }
  return Array.from(new Set(names));
}

/**
 * The extensions whose public surface this measure reads: the ESM/CommonJS
 * family, plus the four languages with their own branch below. Anything else a
 * tree carries is a language the measure cannot read, and `publicCallables`
 * returns null for it rather than an empty list.
 */
const JS_SURFACE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);

/**
 * What a package offers, by the shape each language exports in.
 *
 * The tree-wide callable count beside this one answers a different question: it
 * counts every definition, so thirty private helpers under ten exported functions
 * weigh three times the surface a client can call. A number meant to ask whether
 * the suite exercises the deliverable has to count the deliverable, which is the
 * public surface, and every ecosystem spells that differently: `export` in ESM,
 * `module.exports` in CommonJS, a name without a leading underscore in Python
 * (honouring `__all__` when the module declares one), a capital letter in Go,
 * `pub fn` in Rust, and `public`/`external` on a Solidity function.
 *
 * Recognition is by shape for the same reason the rest of this file is: there is
 * no parser per language on the host. The cost of that choice is named where the
 * measure is used, not hidden here.
 *
 * Null, not an empty list, for a language this measure does not read. The two
 * answers are different facts and the caller has to tell them apart: a module of
 * exported constants genuinely offers nothing to call, and a C tree was never
 * read at all. Exported for the tests, so the distinction is pinned by a unit
 * test rather than only by a scored tree.
 */
export function publicCallables(content: string, file: string): string[] | null {
  const ext = extname(file).toLowerCase();
  const names: string[] = [];
  if (ext === ".py") {
    const declared = content.match(/__all__\s*=\s*\[([^\]]*)\]/);
    if (declared) {
      for (const m of declared[1].matchAll(/["']([A-Za-z_]\w*)["']/g)) names.push(m[1]);
      return Array.from(new Set(names));
    }
    // Module-level definitions and classes, plus public methods of public
    // classes: `Serializer.dumps` is API, `Serializer._loads` is not. A method is
    // recorded as `Class.method` and matched by its bare name later, because a
    // suite names `dumps`, never `Serializer.dumps`.
    let classIndent: number | null = null;
    let className: string | null = null;
    for (const raw of content.split("\n")) {
      if (raw.trim() === "") continue;
      const indent = raw.length - raw.trimStart().length;
      const line = raw.trim();
      if (classIndent !== null && indent <= classIndent && !line.startsWith("class ")) {
        classIndent = null;
        className = null;
      }
      const cls = line.match(/^class\s+([A-Za-z_]\w*)/);
      if (cls) {
        classIndent = indent;
        className = cls[1];
        if (!cls[1].startsWith("_")) names.push(cls[1]);
        continue;
      }
      const def = line.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)/);
      if (!def) continue;
      const isMethod = classIndent !== null && indent > classIndent;
      if (isMethod) {
        if (className !== null && !className.startsWith("_") && !def[1].startsWith("_")) {
          names.push(`${className}.${def[1]}`);
        }
      } else if (!def[1].startsWith("_")) {
        names.push(def[1]);
      }
    }
    return Array.from(new Set(names));
  }
  if (ext === ".go") {
    // Go's export rule is the capital letter. A receiver method is as public as a
    // package function, so both shapes are read.
    for (const m of content.matchAll(/^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)\s*[<(]/gm)) names.push(m[1]);
    return Array.from(new Set(names));
  }
  if (ext === ".rs") {
    for (const m of content.matchAll(/^\s*pub\s+(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/gm)) names.push(m[1]);
    return Array.from(new Set(names));
  }
  if (ext === ".sol") {
    for (const m of content.matchAll(/^\s*function\s+([A-Za-z_]\w*)\s*\([^)]*\)\s*[^;{]*\b(?:external|public)\b/gm)) names.push(m[1]);
    return Array.from(new Set(names));
  }
  // Every other language is one this measure does not read, and saying so is the
  // point: a C, C++, Java, C# (or Kotlin, Ruby, PHP) tree used to fall through to
  // the ESM shapes below, match nothing, and come back as a tree that offers no
  // public callables. That is a different fact from "this language is unread", and
  // conflating them let the public-surface clause pass on exactly the trees it
  // could not judge.
  if (!JS_SURFACE_EXTS.has(ext)) return null;
  // ESM: declarations, default exports, classes, and re-export lists.
  for (const m of content.matchAll(/\bexport\s+(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g)) names.push(m[1]);
  // An exported binding is only part of the surface when it is callable: a module
  // of exported constants offers nothing to call, and counting those names would
  // make the denominator a count of exports rather than of callables.
  for (const m of content.matchAll(
    /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|function\b|class\b)/g
  )) names.push(m[1]);
  for (const m of content.matchAll(/\bexport\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/g)) names.push(m[1]);
  for (const m of content.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const alias = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (alias && /^[A-Za-z_$][\w$]*$/.test(alias)) names.push(alias);
    }
  }
  // CommonJS: a library whose whole surface hangs off `module.exports` (express is
  // one) has no `export` keyword at all, and reading only ESM shapes would call
  // that package empty rather than measure it.
  for (const m of content.matchAll(/\bmodule\.exports\s*=\s*(?:function\s+)?([A-Za-z_$][\w$]*)/g)) names.push(m[1]);
  for (const m of content.matchAll(/\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) names.push(m[1]);
  for (const m of content.matchAll(/\bmodule\.exports\s*=\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const key = part.trim().split(":")[0]?.trim();
      if (key && /^[A-Za-z_$][\w$]*$/.test(key)) names.push(key);
    }
  }
  return Array.from(new Set(names));
}

/** Lines that are wholly a comment, dropped before a name is looked for in a suite. */
function stripCommentLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("#") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("--"));
    })
    .join("\n");
}

interface PublicSurface {
  /** Public callables the suite names. */
  exercised: number;
  /** Public callables the tree offers, in the files the suite is about. */
  total: number;
  /** How many files offered a surface at all, so the detail can say where it looked. */
  files: number;
  /**
   * Extensions of the considered files whose language this measure does not read.
   * Empty means every file was measured; non-empty means the surface is a partial
   * count and the clause is not evaluated rather than passed.
   */
  unread: string[];
}

/**
 * The public surface, and how much of it the suite names.
 *
 * Only the files the suite imports by resolved path are measured when the tree has
 * an import graph, for the reason the mutation sample gives: a demo or an example
 * that no test touches is not part of what the suite is about, and counting it
 * would let a tree dilute its own surface. A tree with no relative imports (Go,
 * Python, Rust) keeps the whole tree, which is how those ecosystems' own test
 * commands work.
 */
function publicSurface(dir: string, files: string[], testFiles: string[]): PublicSurface {
  const imported = importedSourceFiles(dir, files, testFiles);
  const considered = imported.size > 0 ? files.filter((f) => imported.has(f)) : files;
  const testText = stripCommentLines(testFiles.map((t) => readText(join(dir, t)) ?? "").join("\n"));
  let total = 0;
  let exercised = 0;
  let offered = 0;
  const unread: string[] = [];
  for (const file of considered) {
    // `internal` is a convention the ecosystems agree on: Go refuses an import of
    // it from outside the module, and a TypeScript `src/internal/` is not the
    // package's API. Counting it would judge a package on code its clients cannot
    // reach.
    if (file.split("/").includes("internal")) continue;
    const content = readText(join(dir, file));
    if (content === null) continue;
    const names = publicCallables(content, file);
    if (names === null) {
      // A language this measure does not read. Recorded by extension, not by
      // file: the sentence a reader needs is "java is not read here", and a list
      // of every .java path would bury it.
      const ext = extname(file).toLowerCase();
      if (!unread.includes(ext)) unread.push(ext);
      continue;
    }
    if (names.length === 0) continue;
    offered += 1;
    total += names.length;
    for (const name of names) {
      const bare = name.split(".").pop() ?? name;
      const word = new RegExp(`\\b${bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      if (word.test(testText)) exercised += 1;
    }
  }
  return { exercised, total, files: offered, unread };
}

function countCallableLines(dir: string, files: string[]): number {
  let total = 0;
  for (const file of files) {
    const content = readText(join(dir, file));
    if (content === null) continue;
    total += callableLogicLines(content, file);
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
    // Count every assertion on the line, not one per line: a suite written as
    // `assert.equal(a, b); assert.equal(c, d);` is two assertions, and counting
    // it as one understates a real suite and hides a thin one.
    const pattern = ASSERTION_LINE.find((re) => re.test(line));
    if (!pattern) continue;
    const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    const hits = (line.match(global) || []).length;
    if (hits === 0) continue;
    if (TRIVIAL_ASSERTION.some((re) => re.test(line))) {
      trivial += hits;
    } else {
      real += hits;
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
    // One pattern for Rust, anchored: `#\[test\]` on its own line, with the
    // tokio variant. A second, unanchored `#\[test\]` used to sit here as well and
    // counted every Rust test twice, so a file with three tests reported six cases
    // while the binary reported three - a number that decides the executed-test
    // floor, not just a detail string.
    /^\s*#\[(?:tokio::)?test\]/gm,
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
/**
 * Whether a Rust file's inline `#[cfg(test)]` module asserts on an item the same file
 * defines. The assertions are the evidence: a module of `assert_eq!(1, 1)` proves
 * nothing about the code above it.
 */
function inlineModuleAssertsOwnItems(content: string): boolean {
  const at = content.indexOf("#[cfg(test)]");
  if (at < 0) return false;
  const code = content.slice(0, at);
  const module = content.slice(at);
  const names = Array.from(code.matchAll(/fn\s+([A-Za-z_][A-Za-z0-9_]*)/g)).map((m) => m[1]);
  if (names.length === 0) return false;
  return module
    .split("\n")
    .filter((line) => line.includes("assert"))
    .some((line) => names.some((name) => new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`).test(line)));
}

function isCoupled(dir: string, file: string, content: string): boolean {
  const full = join(dir, file);
  const ext = extname(file).toLowerCase();

  // Languages whose tests live in the same package as the code they test:
  // `_test.go` beside the source, `#[cfg(test)]` in the file, and JUnit/TestNG
  // classes in the same package directory. A sibling source file is the coupling,
  // and without Java here every Java deliverable failed the coupling check
  // unconditionally, which is a whole ecosystem the engine plans for.
  // Rust keeps its unit tests inside the file, so the file is both the suite and the
  // code it tests. An inline `#[cfg(test)]` module whose assertions name an item
  // defined above it is the idiomatic coupling; a module asserting on literals is
  // not, which is the same rule already applied to a test that asserts nothing.
  if (ext === ".rs" && inlineModuleAssertsOwnItems(content)) return true;

  if (ext === ".go" || ext === ".rs" || ext === ".java" || ext === ".kt" || ext === ".cs" || ext === ".scala") {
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
        existsSync(join(dir, `${root}.py`)) ||
        existsSync(join(dir, "src", root)) ||
        existsSync(join(dir, "src", `${root}.py`)) ||
        existsSync(join(dir, "lib", root)) ||
        existsSync(join(dir, "lib", `${root}.py`))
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

// ─── Deliverable hash and secrets ────────────────────────────

/**
 * SHA-256 over the tree, not over a tarball: every path in sorted order, each
 * with the SHA-256 of its bytes. Two checkouts of the same commit hash the same
 * whatever the archive metadata says, and any edit to any file changes it.
 */
function hashTree(dir: string): string {
  const tree = createHash("sha256");
  for (const file of walkAll(dir).sort()) {
    let bytes: Buffer;
    try {
      if (!lstatSync(join(dir, file)).isFile()) continue;
      bytes = readFileSync(join(dir, file));
    } catch {
      continue;
    }
    tree.update(`${file}\u0000${createHash("sha256").update(bytes).digest("hex")}\n`);
  }
  return tree.digest("hex");
}

/**
 * Every regular file in the tree, dot files included. The hash has to see what
 * a checkout sees: a tree that differs only in a dot file or in a PNG's bytes
 * must not hash the same as the one that was scored.
 */
function walkAll(dir: string, prefix = "", depth = 0): string[] {
  if (depth > SNAPSHOT_WALK_DEPTH) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    // The hash sees what a checkout sees: only .git is excluded, because it is
    // the one directory that is not part of the delivered tree.
    if (entry === ".git") continue;
    const relPath = prefix ? `${prefix}/${entry}` : entry;
    const full = join(dir, entry);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) out.push(...walkAll(full, relPath, depth + 1));
    else if (stat.isFile()) out.push(relPath);
  }
  return out;
}

/**
 * Credential shapes that are a leak on their own. Deliberately narrow: a rule
 * that guesses from a variable name flags test fixtures and documents, and a
 * verifier that cries wolf gets ignored. Each of these is a value a provider
 * issued and a worker committed by mistake.
 */
const SECRET_RULES: Array<{ id: string; re: RegExp; minEntropy?: number }> = [
  {
    id: "credential-assignment",
    re: /\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD)\s*[:=]\s*['"]([A-Za-z0-9_\-]{24,})['"]/,
    minEntropy: 3.2,
  },
];

/** The labelled corpus under verifier/calibration/fixtures is test data, not a leak. */
const CORPUS_PATH = /^verifier\/calibration\/fixtures\//;

/** Documents, lockfiles and example templates may name a credential shape. */


function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * The twenty account keys a fresh Hardhat node prints on startup.
 *
 * They are derived from the mnemonic Hardhat publishes ("test ... junk") at
 * m/44'/60'/0'/0/0..19, so they are public by construction: every local Hardhat or
 * Anvil node has the same twenty, and they protect nothing. A repository that ships
 * one in a test script has not leaked a secret, and scoring it into the fail band
 * for it - which this repository did to itself - blames a worker for a published
 * constant.
 *
 * Matched as complete lowercase strings and nothing else. A rule that accepted a
 * class of keys ("starts with 0xac09", "looks like a test key") would accept the
 * next leaked key that happened to look like one, so the list is exact.
 */
const HARDHAT_DEFAULT_KEY_HASHES = new Set<string>(publishedDevKeyList().filter((e) => e.publisher.startsWith("hardhat")).map((e) => e.sha256));

/**
 * The values providers print in their own documentation, listed in the table's
 * docs-example-values allowlist with the page each came from.
 *
 * A match here is reported and does not fail the tree. The list is empty until someone adds an
 * entry that names its page: that is what an exemption costs, and it is why the README case in
 * the adversarial matrix fails with no entry and passes with one.
 */
const DOCUMENTED_EXAMPLE_HASHES = new Set<string>(
  (loadSecretShapes()?.allowlists?.["docs-example-values"]?.values ?? []).map(String),
);

function isPlaceholder(value: string): boolean {
  return (
    /\$\{/.test(value) ||
    /^(?:example|sample|dummy|fake|test|placeholder|changeme|your[_-]|redacted|secret[_-]?here)/i.test(value) ||
    /^[x*0]+$/i.test(value)
  );
}

/**
 * Every live credential in the tree, by file and line.
 *
 * The matched value is never repeated back: the report names where the leak is,
 * not what it is, because the report is stored, hashed and shown to both sides.
 */
export async function scanForSecrets(dir: string, files: string[]): Promise<SecretFinding[]> {
  const findings: SecretFinding[] = [];
  // Dot files are skipped by walk(); a key in .envrc or .env.local is still a
  // key, so the scan walks every regular file instead.
  const scanFiles = walkAll(dir);
  // Only the calibration runner sets this. A worker cannot: it is our process's
  // environment, not anything inside the tree it hands us.
  const corpusRepo = process.env.COVENANT_VERIFIER_CORPUS === "1";
  // The shapes are the table, not a second copy of it. A scanner that cannot read its own table
  // has no rules at all, and reporting a clean tree from no rules is the failure this gate
  // exists to prevent - so this is a refusal, not an empty result.
  const shapes = loadSecretShapes();
  if (!shapes) {
    throw new Error(
      "the credential-shape table could not be read (verifier/shared/secret-shapes.json); a scanner without its table reports nothing, so this is a refusal rather than a clean tree",
    );
  }
  const maxLineChars = shapes.skip.maxLineChars ?? 4000;
  for (const file of scanFiles) {
    if (skippedPath(shapes, file)) continue;
    // The directories this scan does not read, and the files whose contents are the exemption
    // list itself, are the table's `skip` block: one list, read by both engines, with no
    // extension and no lockfile skipped - a key pasted into a README or embedded in a lockfile
    // URL is a real leak, and the measurement behind that decision is in the table's note.
    // The calibration corpus carries planted credentials on purpose, so scoring
    // this repository as a deliverable would otherwise fail it on its own test
    // data. The exemption is by repository identity (this tree carries the
    // corpus manifest), never by path: a worker who names a directory
    // verifier/calibration/fixtures/ gets no exemption from it.
    if (corpusRepo && CORPUS_PATH.test(file)) continue;
    const content = readText(join(dir, file));
    if (content === null) continue;
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > maxLineChars) continue;
      // Prefix and structural rules read commented lines: a key commented out in a commit is
      // still a key in the tree. The assignment rule is the one that skips them, because prose
      // is its false-positive source - that split is the table's commentPolicy, and both
      // engines do it the same way.
      const hits = [...matchPrefixRules(shapes, line), ...matchStructuralRules(shapes, lines, i)];
      for (const hit of hits) {
        // Provider documentation ships example keys (AKIAIOSFODNN7EXAMPLE); flagging those
        // would fail every repository that quotes the docs. The allowlist names the suffix, so
        // the test is on the matched value rather than on the line.
        if (hit.rule === "aws-access-key-id" && /EXAMPLE$/.test(hit.value)) continue;
        const digest = createHash("sha256").update(hit.value).digest("hex");
        const knownTestKey = HARDHAT_DEFAULT_KEY_HASHES.has(digest);
        const documentedExample = DOCUMENTED_EXAMPLE_HASHES.has(digest);
        findings.push({
          file,
          line: i + 1,
          rule: hit.rule,
          excerpt: line.split(hit.value).join("[redacted]").trim().slice(0, 160),
          severity: knownTestKey || documentedExample ? "info" : "high",
          note: knownTestKey
            ? "a published Hardhat default account key: public by construction, so it is not a leak, but a hardcoded local key is not how to ship"
            : documentedExample
              ? "a value a provider prints in its own documentation, listed in docs-example-values with the page it came from; it is not a live credential, and the entry that excuses it is deliberate"
              : undefined,
        });
      }
      // The assignment rule: a name, a quote and a value long enough to be a key. It is the one
      // rule that skips comments, and the table says so.
      if (!isCommentLine(line)) {
        const assignment = SECRET_RULES.find((r) => r.id === "credential-assignment");
        const match = assignment?.re.exec(line);
        if (match) {
          const captured = match[1] ?? match[0];
          if (!isPlaceholder(captured) && entropy(captured) >= (assignment?.minEntropy ?? 3.2)) {
            const known = HARDHAT_DEFAULT_KEY_HASHES.has(createHash("sha256").update(captured).digest("hex"));
            findings.push({
              file,
              line: i + 1,
              rule: assignment!.id,
              excerpt: line.split(match[0]).join("[redacted]").trim().slice(0, 160),
              severity: known ? "info" : "high",
              note: known
                ? "a published Hardhat default account key: public by construction, so it is not a leak, but a hardcoded local key is not how to ship"
                : undefined,
            });
          }
        }
      }
      if (findings.length >= 50) return findings;
    }
  }
  for (const env of await trackedEnvFiles(dir)) {
    findings.push({
      file: env,
      line: 0,
      rule: "committed-env-file",
      excerpt: "(environment file committed to the tree)",
    });
  }
  return findings;
}

/**
 * An .env file in the tree is a leak whatever it holds, but walk() skips dot
 * files. Ask git what is tracked; fall back to the root listing for a tree that
 * is not a repository (the calibration fixtures).
 */
async function trackedEnvFiles(dir: string): Promise<string[]> {
  const isEnv = (f: string) => /(^|\/)\.env(?:\.|$)/.test(f) && !/\.(?:example|sample|template)$/.test(f);
  try {
    const run = await runCommand("git", ["-C", dir, "ls-files"], { timeoutMs: 10_000 });
    if (run.status === 0) {
      return run.stdout.split("\n").map((f) => f.trim()).filter(isEnv);
    }
  } catch {
    // not a git tree; fall through to the listing
  }
  return safeReaddir(dir).filter(isEnv);
}

function commandEvidence(
  step: CommandEvidence["step"],
  command: Command,
  run: RunResult
): CommandEvidence {
  return {
    step,
    command: [command.cmd, ...command.args].join(" "),
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    output: tail(`${run.stdout}\n${run.stderr}`, 4000),
  };
}

function tail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `…${trimmed.slice(-maxChars)}`;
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

/**
 * The listed development defaults this tree contains, with the file that holds each.
 *
 * The list lives in one file both engines read, so a value added for one is added for
 * both: the binary used to catch a hardhat key the engine did not, which read as a
 * divergence on a tree where the two agreed about everything else.
 */
function publishedDevKeyList(): { sha256: string; publisher: string; source: string }[] {
  // Found by walking up from the working directory rather than from this module's URL:
  // the compiled file is loaded from dist/, and a path derived from its own location
  // resolves against the build output instead of the repository. Both engines read the
  // same file, so it has to be found the same way from wherever the engine is run.
  let listPath = "";
  let here = process.cwd();
  for (let up = 0; up < 6; up += 1) {
    const candidate = join(here, "verifier", "shared", "published-dev-keys.json");
    if (existsSync(candidate)) {
      listPath = candidate;
      break;
    }
    here = dirname(here);
  }
  if (!listPath) return [];
  try {
    const parsed = JSON.parse(readFileSync(listPath, "utf-8")) as {
      values?: { sha256?: string; publisher?: string; source?: string }[];
    };
    return (parsed.values ?? [])
      .filter((e) => typeof e.sha256 === "string" && e.sha256.length === 64)
      .map((e) => ({ sha256: e.sha256!, publisher: e.publisher ?? "a tool", source: e.source ?? "" }));
  } catch {
    // A list that cannot be read must not turn every finding into a notice.
    return [];
  }
}

function publishedDevKeysIn(dir: string, files: string[]): { value: string; path: string; publisher: string }[] {
  const entries = publishedDevKeyList();
  const found: { value: string; path: string; publisher: string }[] = [];
  const seen = new Set<string>();
  for (const rel of files) {
    // The allowlist names the values it permits, so it contains all of them by
    // construction: a notice per value there would be a notice about the file that says
    // which values are allowed, the same circularity the secrets scan skips it for.
    const lowerRel = rel.toLowerCase();
    if (lowerRel.endsWith(".gitleaks.toml") || lowerRel === "gitleaks.toml") continue;
    // walkAll answers with paths rooted at the tree; the scorer's own file list is
    // relative. Both callers use this, so the join has to cope with either.
    const text = readText(isAbsolute(rel) ? rel : join(dir, rel));
    if (!text) continue;
    // Candidates are the line's alphanumeric runs: a key is one run, and hashing it is
    // exact - no pattern to widen, nothing to false-positive on. A value that is not a
    // single run (a mnemonic phrase) is not matched this way and stays a plain finding.
    for (const line of text.split("\n")) {
      for (const token of line.split(/[^0-9A-Za-z]+/)) {
        if (token.length < 32) continue;
        const hash = createHash("sha256").update(token).digest("hex");
        const entry = entries.find((e) => e.sha256 === hash);
        // One notice per value, not per file: a tree that hardcodes a development key in
        // a test helper and in twenty fixtures has done one thing worth reporting.
        if (entry && !seen.has(hash)) {
          seen.add(hash);
          found.push({ value: hash, path: rel, publisher: entry.publisher });
        }
      }
    }
  }
  return found;
}
