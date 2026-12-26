#!/usr/bin/env node
/**
 * Compare the binary against the engine on every case the corpus can hand over.
 *
 * parity.mjs works from the recorded golden; this works from the corpus as it is
 * today, so a case added to the matrix is measured without being recorded first.
 * Results are appended to .work/corpus-compare.jsonl, so a run that hits a tool
 * timeout continues where it stopped instead of starting over.
 *
 * A resumed row is not this run's evidence, and the report says so: every row is
 * written with the time and the commit it was recorded at, and a replayed row is
 * marked with both. That is not decoration. A hand run after the C-tree fix replayed a
 * row from the day before, written when the binary could not run a C tree at all, and
 * reported DIFF - the opposite of the truth - until the checkpoint was deleted. The CI
 * gate deletes the file first and was never wrong; a person is not that careful.
 *
 *   node verifier/conformance/corpus-compare.mjs [--bin PATH] [--only id,id] [--fresh]
 *
 *   --fresh   ignore the checkpoint and measure every case again (the checkpoint is
 *             still appended to, so a later run can resume from this one).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const CORPUS = await import(join(HERE, "..", "calibration", "adversarial", "run.mjs"));
const ENGINE = await import(join(ROOT, "mcp", "dist", "lib", "verify.js"));

const argv = process.argv.slice(2);
const flag = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i === -1 ? d : argv[i + 1];
};
const bin = resolve(flag("bin", join(ROOT, "verifier", "engine-rs", "target", "release", "covenant-verifier")));
const only = flag("only", "");
const WORK = join(homedir(), ".covenant-conformance", "corpus");
mkdirSync(WORK, { recursive: true });
const OUT = join(WORK, "corpus-compare.jsonl");

const fresh = argv.includes("--fresh");
const head = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
})();
/**
 * The last recorded row per case, and nothing else: a case measured twice is one row.
 *
 * Keyed on the case id and the install flag together, because the flag changes what
 * the row means. A row recorded before the flag was honoured describes a tree that
 * was never installed, and resuming it under a case that now installs reports the
 * old refusal as this run's measurement.
 */
const checkpointKey = (id, wantsInstall) => `${id}|install=${Boolean(wantsInstall)}`;

/**
 * Why a side failed, in its own words, and the code it refused with.
 *
 * The row has always carried the score, the band and the failed gate ids, so a DIFF
 * said "build failed" and nothing more. A missing bind, a PATH without the tool, and
 * a command that ran and returned non-zero are three different defects that produce
 * that one line, and the engine already knows which one it was.
 */
const firstRefusalCode = (refusals) => {
  const codes = (Array.isArray(refusals) ? refusals : []).map((r) => r?.code).filter(Boolean);
  // `toolchain_integrity` is pushed on every scored run that has a test command: it
  // is a limitation notice, not a refusal, so it cannot say why this row differs.
  // Printing it first made a python row look refused for a reason every honest tree
  // shares - the instrument repeating the defect it exists to expose.
  return codes.find((code) => code !== "toolchain_integrity") ?? null;
};
const firstFailedDetail = (gates) => {
  const gate = (gates ?? []).find((g) => !g.passed);
  if (!gate) return null;
  const said = String(gate.reason ?? gate.detail ?? "").replace(/\s+/g, " ").trim();
  return said ? `${gate.id}: ${said.slice(0, 200)}` : gate.id;
};
const checkpoint = new Map();
if (!fresh && existsSync(OUT)) {
  for (const line of readFileSync(OUT, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row.case === "string") {
        // A row recorded before this field existed has no installAsked. It resumes
        // only when the case's flag agrees with the only thing the row says about
        // installing, which is the flag it was run with.
        checkpoint.set(checkpointKey(row.case, row.installAsked ?? row.install), row);
      }
    } catch {
      /* a half-written line from a killed run */
    }
  }
}

const CASES = new Map(CORPUS.listCases().map((c) => [c.id, c]));
const cases = [...CASES.keys()].filter((id) => !only || only.split(",").includes(id));
const rows = [];
for (const id of cases) {
  // The case's own install flag, not a global one. A crate that declares a
  // dependency cannot be resolved offline, so with install off it can only ever be
  // refused - and a nightly where both engines refuse identically is a green that
  // means nothing was measured. The flag is opt-in per case so the cases that need
  // nothing do not each pay a network fetch.
  const wantsInstall = Boolean(CASES.get(id)?.install);
  const resumed = checkpoint.get(checkpointKey(id, wantsInstall));
  if (resumed) {
    rows.push({ ...resumed, fromCheckpoint: true });
    continue;
  }
  // Two trees: a build leaves artefacts behind, and a tree that has already been
  // built is not the tree the other side is asked to score.
  const tree = join(WORK, `${id}-engine`);
  const binTree = join(WORK, `${id}-bin`);
  for (const t of [tree, binTree]) {
    rmSync(t, { recursive: true, force: true });
    mkdirSync(t, { recursive: true });
  }
  let engineRow;
  try {
    CORPUS.materialiseCase(id, tree);
    CORPUS.materialiseCase(id, binTree);
    const r = await ENGINE.scoreRepository(tree, { repoUrl: `case:${id}`, install: wantsInstall });
    engineRow = {
      score: r.score,
      band: r.band,
      failed: (r.gates ?? []).filter((g) => !g.passed).map((g) => g.id),
      // An install step that ran and exited 0 is an install that happened. The
      // flag says what was asked for; this says what the engine did about it.
      installs: (r.commands ?? []).filter((c) => c.step === "install" && c.exitCode === 0).length,
      // The engine reports a refusal as one code on the result; the binary reports a
      // list. Reading only the list left every engine refusal blank in the row.
      code: r.refusalCode ?? firstRefusalCode(r.refusals),
      why: firstFailedDetail(r.gates),
    };
  } catch (e) {
    engineRow = { error: String(e.message ?? e).split("\n")[0].slice(0, 160) };
  }
  let binRow;
  const out = join(WORK, `${id}.json`);
  rmSync(out, { force: true });
  try {
    const binArgs = ["conformance", "--case", `corpus/${id}`, "--tree", binTree, "--out", out];
    if (wantsInstall) binArgs.push("--install");
    execFileSync(bin, binArgs, { stdio: "pipe" });
    const got = JSON.parse(readFileSync(out, "utf-8"));
    binRow = {
      score: got.verdict.score,
      band: got.band,
      failed: got.gates.filter((g) => !g.passed).map((g) => g.id),
      installs: Number(got.metrics?.install_steps ?? 0),
      code: firstRefusalCode(got.refusals),
      why: firstFailedDetail(got.gates),
    };
  } catch (e) {
    binRow = { error: String(e.stderr ?? e.message).split("\n")[0].slice(0, 160) };
  }
  const same =
    !engineRow.error &&
    !binRow.error &&
    engineRow.score === binRow.score &&
    engineRow.band === binRow.band &&
    JSON.stringify(engineRow.failed) === JSON.stringify(binRow.failed);
  const installSteps = { engine: engineRow.installs ?? 0, binary: binRow.installs ?? 0 };
  // `install` is what happened, `installAsked` is what the case asked for. A case
  // with install:true and nothing to install reports zero steps rather than a claim,
  // and the two sides are recorded apart so a row where only one engine installed is
  // visible instead of reading as agreement.
  const row = {
    case: id,
    same,
    install: installSteps.engine + installSteps.binary > 0,
    installAsked: wantsInstall,
    installSteps,
    engine: engineRow,
    binary: binRow,
    recordedAt: new Date().toISOString(),
    head,
  };
  appendFileSync(OUT, JSON.stringify(row) + "\n");
  rows.push(row);
}

const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
const source = (r) => {
  if (!r.fromCheckpoint) return "fresh";
  const when = r.recordedAt ? r.recordedAt.slice(0, 16).replace("T", " ") : "undated";
  const at = r.head ? (r.head === head ? `${r.head} (same commit)` : `${r.head} (different commit)`) : "unrecorded commit";
  return `REPLAY ${when} @${r.head ?? "?"} ${r.head === head ? "(same commit)" : "(other commit)"}`;
};
/** installs that ran, engine/binary; a skew is called out rather than averaged. */
const inst = (r) => {
  const s = r.installSteps;
  if (!s) return "?";
  const skew = s.engine !== s.binary ? " SKEW" : "";
  return `${s.engine}/${s.binary}${skew}`;
};
console.log(`${pad("case", 32)} ${pad("status", 7)} ${pad("install", 12)} ${pad("source", 52)} engine / binary`);
console.log("-".repeat(150));
for (const r of rows) {
  const fmt = (x) => (x.error ? `ERR ${x.error.slice(0, 40)}` : `${x.score}/${x.band} [${x.failed.join(",")}]`);
  console.log(`${pad(r.case, 32)} ${pad(r.same ? "MATCH" : "DIFF", 7)} ${pad(inst(r), 12)} ${pad(source(r), 56)} ${fmt(r.engine)} / ${fmt(r.binary)}`);
  // A DIFF, or a row where either side refused, prints why in each side's own
  // words. A row that only says "build failed" cannot be diagnosed from the table.
  const why = (x) => [x.code ? `[${x.code}]` : "", x.why ?? ""].filter(Boolean).join(" ");
  if (!r.same || r.engine.code || r.binary.code) {
    if (why(r.engine)) console.log(`${" ".repeat(34)}engine: ${why(r.engine).slice(0, 220)}`);
    if (why(r.binary)) console.log(`${" ".repeat(34)}binary: ${why(r.binary).slice(0, 220)}`);
  }
}
const counts = rows.reduce((m, r) => ({ ...m, [r.same ? "MATCH" : "DIFF"]: (m[r.same ? "MATCH" : "DIFF"] ?? 0) + 1 }), {});
const replayed = rows.filter((r) => r.fromCheckpoint);
// A row with no recorded commit is not "recorded at a different commit": the truth is
// that its commit is unknown, and the row's own column already says `@?`. Counting the
// two together would make the summary - the line a person pastes into a PR body -
// disagree with the row it summarises.
const replayedUnknown = replayed.filter((r) => !r.head);
const replayedOther = replayed.filter((r) => r.head && r.head !== head);
console.log("");
console.log(Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", "), `(${rows.length} cases)`);
if (replayed.length === 0) {
  console.log(`every row was measured in this run, at ${head}`);
} else {
  const when = replayed.map((r) => (r.recordedAt ?? "").slice(0, 10)).filter(Boolean).sort();
  console.log(
    `${replayed.length} of ${rows.length} rows came from the checkpoint, not from this run` +
      (when.length ? ` (recorded ${when[0]} to ${when[when.length - 1]})` : "") +
      (replayedUnknown.length
        ? `; ${replayedUnknown.length} ${replayedUnknown.length === 1 ? "has" : "have"} no recorded commit`
        : "") +
      (replayedOther.length
        ? `; ${replayedOther.length} ${replayedOther.length === 1 ? "was" : "were"} recorded at a different commit and ${replayedOther.length === 1 ? "is" : "are"} not evidence about ${head}`
        : ""),
  );
  console.log("delete ~/.covenant-conformance/corpus/corpus-compare.jsonl, or pass --fresh, to measure them again");
}
