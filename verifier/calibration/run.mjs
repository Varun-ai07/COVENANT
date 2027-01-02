#!/usr/bin/env node
/**
 * Calibration runner for the COVENANT verifier.
 *
 *   node verifier/calibration/run.mjs                # score every case, check the contract
 *   node verifier/calibration/run.mjs --repeat 2     # score twice, prove the score is stable
 *   node verifier/calibration/run.mjs --only covenant --json
 *
 * The contract the verifier has to hold:
 *   every bad case  <= 39  (fail band)
 *   every good case >= 80  (pass band)
 *   worst good - best bad >= 30
 *
 * Exits non-zero when the contract is broken, so this is a test, not a report.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exportWorkingTree } from "./clean-export.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const WORK = join(process.env.TMPDIR || "/tmp", "covenant-calibration");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const has = (name) => args.includes(`--${name}`);
const repeat = Number(flag("repeat", "1"));
// Comma-separated, so a subset can be scored without editing the manifest. The
// corpus is slow on purpose (it clones, installs, builds and tests real trees), so
// being able to score two cases while iterating is worth the three lines.
const only = flag("only", null);
const skip = flag("skip", null);
const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : null);
const onlyIds = list(only);
const skipIds = list(skip);
const asJson = has("json");

const enginePath = join(ROOT, "mcp", "dist", "lib", "verify.js");
if (!existsSync(enginePath)) {
  console.error("mcp/dist is not built. Run `npm run build` first.");
  process.exitCode = 2;
  throw new Error("build mcp first");
}
const { scoreRepository, cloneRepo, ENGINE_VERSION } = await import(enginePath);

const manifest = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8"));
const cases = manifest.cases.filter(
  (c) => (!onlyIds || onlyIds.includes(c.id)) && (!skipIds || !skipIds.includes(c.id))
);
const contract = manifest.contract;

/** A fresh copy of the case: a pinned clone, or a copy of the committed fixture. */
async function materialise(entry) {
  const dir = join(WORK, entry.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  if (entry.kind === "local") {
    // The branch under test is not pushed, so its own tree is the one measured - but
    // measured as a clean export, not as the working copy. A working copy is a deliverable
    // plus whatever the developer's last command left in it: this repository's carried a
    // stale target/, the secrets gate read it, and three findings were recorded against the
    // protocol's own tree. The gate was right about what it read; the input was dirty. The
    // export is what a checkout would contain - tracked plus untracked-but-not-ignored - so
    // a local build output cannot become the tree under test, and uncommitted work still is.
    const exported = exportWorkingTree(resolve(ROOT, entry.path ?? "."), dir);
    if (!asJson) {
      console.log(`export: ${exported.copied} file(s) from the working tree, .gitignore honoured${exported.notFiles.length ? `, ${exported.notFiles.length} listed path(s) not a regular file` : ""}`);
    }
    return dir;
  }
  if (entry.kind === "git") {
    return await cloneRepo(entry.url, entry.commit);
  }
  cpSync(join(HERE, "fixtures", entry.id), dir, { recursive: true });
  return dir;
}

async function score(entry) {
  const dir = await materialise(entry);
  // The corpus carries planted credentials by design. This flag is the only way
  // the engine learns it is scoring the corpus itself; it cannot be set from
  // inside a deliverable.
  if (entry.kind === "local") process.env.COVENANT_VERIFIER_CORPUS = "1";
  else delete process.env.COVENANT_VERIFIER_CORPUS;
  // Every case is scored from a directory this harness owns, so every one is removed
  // afterwards. The local case is no longer an exception: it is scored from its export.
  const ephemeral = true;
  try {
    // `await` is load-bearing, not decoration. Without it the `finally` below runs
    // the moment the promise is created - at scoreRepository's first internal
    // await, which is the git probe before the metrics - and deletes the tree the
    // scoring is still reading. Every cloned case then scored an empty directory:
    // bwrap failed to bind a path that no longer existed, the engine reported
    // "dependency install failed", and a good repository landed in the fail band
    // for the harness's bug. Only the local case survived, because it is scored in
    // place and never removed.
    return await scoreRepository(dir, {
      repoUrl: entry.url ?? `fixture:${entry.id}`,
      commit: entry.commit,
      requirements: entry.note ?? "",
    });
  } finally {
    if (ephemeral) rmSync(dir, { recursive: true, force: true });
  }
}

const gateIds = ["build", "tests_execute", "assertions", "code_substance", "test_substance", "secrets"];
const mark = (report) => gateIds.map((id) => (report.gates.find((g) => g.id === id)?.passed ? "+" : "-")).join("");
const pad = (s, n) => String(s).padEnd(n);

if (!asJson) console.log(`engine ${ENGINE_VERSION} · ${cases.length} cases · repeat ${repeat}`);
if (!asJson) {
  console.log("");
  console.log(`${pad("case", 24)} ${pad("label", 6)} ${pad("score", 6)} ${pad("band", 13)} ${pad("gates", 7)} reason`);
  console.log("-".repeat(110));
}

const rows = [];
let violations = 0;

for (const entry of cases) {
  const runs = [];
  for (let i = 0; i < repeat; i++) runs.push(await score(entry));
  const first = runs[0];
  const stable = runs.every((r) => r.score === first.score && r.band === first.band);
  const failedGate = first.gates.find((g) => !g.passed);
  const reason = first.inconclusiveReason ?? failedGate?.reason ?? (failedGate ? `${failedGate.id} failed` : "all gates passed");
  rows.push({
    id: entry.id,
    label: entry.label,
    note: entry.note,
    commit: first.commit,
    score: first.score,
    band: first.band,
    verdict: first.verdict,
    gates: Object.fromEntries(first.gates.map((g) => [g.id, g.passed])),
    metrics: first.metrics,
    signals: first.signals,
    evidenceHash: first.evidenceHash,
    stable,
    scores: runs.map((r) => r.score),
    reason,
  });
  if (!asJson) {
    console.log(
      `${pad(entry.id, 24)} ${pad(entry.label, 6)} ${pad(first.score, 6)} ${pad(first.band, 13)} ${pad(mark(first), 7)} ${reason.slice(0, 62)}`
    );
  }
}

const goods = rows.filter((r) => r.label === "good");
const bads = rows.filter((r) => r.label === "bad");
const worstGood = goods.length ? Math.min(...goods.map((r) => r.score)) : NaN;
const bestBad = bads.length ? Math.max(...bads.map((r) => r.score)) : NaN;
const margin = worstGood - bestBad;

for (const r of bads) {
  if (r.score > contract.badMax) {
    violations++;
    if (!asJson) console.log(`  VIOLATION ${r.id}: bad case scored ${r.score}, must be <= ${contract.badMax}`);
  }
}
for (const r of goods) {
  if (r.score < contract.goodMin) {
    violations++;
    if (!asJson) console.log(`  VIOLATION ${r.id}: good case scored ${r.score}, must be >= ${contract.goodMin}`);
  }
}
if (goods.length && bads.length && margin < contract.minMargin) {
  violations++;
  if (!asJson) console.log(`  VIOLATION margin: worst good ${worstGood} - best bad ${bestBad} = ${margin}, must be >= ${contract.minMargin}`);
}
if (repeat > 1) {
  for (const r of rows) {
    if (!r.stable) {
      violations++;
      if (!asJson) console.log(`  VIOLATION determinism: ${r.id} scored ${r.scores.join(", ")} across runs`);
    }
  }
}

if (asJson) {
  console.log(JSON.stringify({ engine: ENGINE_VERSION, contract, worstGood, bestBad, margin, violations, rows }, null, 2));
} else {
  console.log("");
  console.log(`worst good ${worstGood} · best bad ${bestBad} · margin ${margin} (needs >= ${contract.minMargin})`);
  console.log(
    violations === 0
      ? "contract holds"
      : `${violations} violation(s)`
  );
}

// exitCode, not exit(): process.exit() truncates a large JSON write to a pipe.
process.exitCode = violations === 0 ? 0 : 1;
