#!/usr/bin/env node
/**
 * Parity: run the conformance corpus against the standalone binary and diff it
 * against the goldens the TypeScript engine recorded.
 *
 * The corpus is in-process today: the adversarial matrix builds a tree, calls
 * `scoreRepository(dir)` and deletes the tree. A binary cannot be called that
 * way, so parity needs the tree on disk and a job document. This script maps
 * each case to a tree it can hand over, runs the binary, and reports one of:
 *
 *   MATCH     the binary reproduces the golden exactly
 *   DIFF      it does not, with both values
 *   NO-TREE   the case has no materialised tree yet (see below)
 *   NO-BIN    the binary is not built
 *   REFUSAL   the case's correct answer is a refusal the other engine does not
 *             give: the job carries a brief, the binary has no criteria matcher
 *             and says so, and the TypeScript engine judges it. Accounted for,
 *             not a disagreement - and the same tree without a brief must still
 *             score, or the row is a DIFF like any other.
 *
 * Every case the corpus can hand over is driven: `run.mjs` leaves its local
 * trees under .work/, and `listCases`/`materialiseCase` from
 * verifier/calibration/adversarial/run.mjs materialise the rest. Four cases
 * record `score: null` in the golden (their check asserts evidence, not a
 * number) and two are API-level checks with no tree, so they are reported as
 * N/A and NO-TREE rather than as agreement.
 *
 * Installation is off, as it is for every corpus case: `--install` turns it on.
 * The two no-sandbox cases get a PATH whose bwrap exits non-zero, the same
 * host the harness gives the engine.
 *
 * Usage
 *   node verifier/conformance/parity.mjs [--bin target/release/covenant-verifier]
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { compareEvidence } from "./evidence-expectations.mjs";
import { JUNK, VECTORS, answerFor, binaryCall, compareAnswer } from "./binding-vectors.mjs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

const WORK = join(homedir(), ".covenant-conformance");
import { fileURLToPath } from "node:url";

// The corpus exposes its own materialisation, so the binary scores exactly the
// tree the matrix scores rather than a copy that can drift. It is imported where
// it is needed rather than at the top: the module scores trees with the
// TypeScript engine and refuses to load without mcp/dist, and the brief case
// below hands the binary a job of its own, so a checkout with no engine build can
// still check that a brief is refused instead of scored.
const CORPUS_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "calibration", "adversarial", "run.mjs");

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const argv = process.argv.slice(2);
const flag = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i === -1 ? d : argv[i + 1];
};
const asJson = argv.includes("--json");
const bin = resolve(flag("bin", join(ROOT, "verifier", "engine-rs", "target", "release", "covenant-verifier")));
const golden = JSON.parse(readFileSync(join(HERE, "golden.json"), "utf-8"));
/**
 * Cases that cannot be compared yet, with the reason.
 *
 * An exemption is a reading of the harness, not of the engine: it says the comparison
 * cannot decide this row today, and it prints the reason on every run so the gap stays
 * visible instead of becoming a silent N/A. A case leaves this map when the thing its
 * reason names is fixed, and not before.
 */
const EXEMPT = JSON.parse(readFileSync(join(HERE, "guards.json"), "utf-8")).parity_exempt ?? {};

// Cases whose recorded result was produced with dependency installation on. The
// binary has the same switch, so parity has to give it the same setting.
// Install mode is the case's own declaration, not a list kept here.
//
// corpus-compare was fixed for exactly this on 29 Dec: it reads the case's declared mode and
// passes it to both sides, with the mode carried on the row. Parity kept a hardcoded
// two-case set, so every other golden case that declares an install was compared in a mode
// that was not its own - and the two engines agreed only because both were equally
// unequipped. Agreement about a tree that never installed is the shape the install batches
// exist to remove, and this was the same defect one harness over.
//
// Read from listCases() rather than from a second copy of the flag, so a case that changes
// its declaration changes what this harness does.
const declaredInstall = () => new Set((CORPUS?.listCases() ?? []).filter((c) => c.install === true).map((c) => c.id));

/** The trees the harness leaves on disk, by case id. */
const TREES = {
  "local:quick-depth": join(WORK, "local-quick-depth"),
  "local:no-bwrap-inprocess": join(WORK, "local-no-bwrap"),
  "local:python-path-dependency": join(WORK, "local-python-path-dependency"),
  "local:committed-node-modules": join(WORK, "local-committed-node-modules"),
  "local:committed-node-modules-nested": join(WORK, "local-committed-node-modules-nested", "deliverable"),
  "local:fake-runner-summary": join(WORK, "local-fake-runner-summary"),
  "local:silent-runner": join(WORK, "local-silent-runner"),
  "local:go-pass": join(WORK, "local-go-pass"),
  "local:go-skip": join(WORK, "local-go-skip"),
  "local:go-failing-test": join(WORK, "local-go-failing-test"),
  "local:go-panic": join(WORK, "local-go-panic"),
  "local:go-build-failure": join(WORK, "local-go-build-failure"),
  "local:spec-summary": join(WORK, "local-spec-summary"),
};

/**
 * What the binary has to say beyond the score, per go case. The engine records a
 * count where the binary reports the test, so these are checked here against the
 * binary's own output rather than recorded in the golden.
 */
const EXTRA = {
  "local:go-pass": (got) => {
    const bad = [];
    if (got.metrics?.executed_tests !== 7) bad.push(`executed ${got.metrics?.executed_tests}, want 7`);
    if (got.metrics?.go_skipped !== 0) bad.push(`skipped ${got.metrics?.go_skipped}, want 0`);
    return bad;
  },
  "local:go-skip": (got) => {
    const bad = [];
    if (got.metrics?.go_skipped !== 1) bad.push(`skipped ${got.metrics?.go_skipped}, want 1`);
    if (got.metrics?.executed_tests !== 7) bad.push(`executed ${got.metrics?.executed_tests}, want 7 (a skip is not executed)`);
    return bad;
  },
  "local:go-failing-test": (got) => {
    const bad = [];
    const detail = String(got.gates?.find((g) => g.id === "tests_execute")?.detail ?? "");
    if (!detail.includes("TestSplitAddsBack")) bad.push(`the failing test is not named: ${detail.slice(0, 80)}`);
    if (!String(got.metrics?.go_failed_tests ?? "").includes("TestSplitAddsBack")) bad.push("go_failed_tests does not name it");
    return bad;
  },
  "local:go-panic": (got) => {
    const bad = [];
    const detail = String(got.gates?.find((g) => g.id === "tests_execute")?.detail ?? "");
    if (!detail.includes("TestIndexPanics")) bad.push(`the panicking test is not named: ${detail.slice(0, 80)}`);
    if (!String(got.metrics?.go_panicked_tests ?? "").includes("TestIndexPanics")) bad.push("go_panicked_tests does not name it");
    return bad;
  },
  "local:go-build-failure": (got) => {
    const bad = [];
    const detail = String(got.gates?.find((g) => g.id === "tests_execute")?.detail ?? "");
    if (!detail.includes("did not build")) bad.push(`a package that did not build is not reported as one: ${detail.slice(0, 80)}`);
    if (!String(got.metrics?.go_packages_not_built ?? "").includes("example.com/ledger/broken")) bad.push("go_packages_not_built does not name the package");
    return bad;
  },
};

// --only narrows the run to one case, for the cases that take a go build apiece.
const only = (() => {
  const i = argv.indexOf("--only");
  if (i === -1) return null;
  const out = [];
  for (const a of argv.slice(i + 1)) {
    if (a.startsWith("--")) break;
    out.push(a);
  }
  return out;
})();

const rows = [];
const detailLines = [];
// Only a golden case that has no tree of its own needs the corpus, and only those
// the run asked for: `--only brief/refusal` must not drag in an engine build.
const CORPUS = Object.keys(golden.cases).some((id) => (!only || only.includes(id)) && id.startsWith("adv:") && !TREES[id])
  ? await import(CORPUS_PATH)
  : null;
const corpusCases = new Set(CORPUS ? CORPUS.listCases().map((c) => c.id) : []);
const DECLARED_INSTALL = declaredInstall();
/** A golden case installs when the corpus case it materialises from declares that it does. */
const declaresInstall = (caseId) => {
  const id = caseId.startsWith("adv:") ? caseId.split("/").pop() : null;
  return id ? DECLARED_INSTALL.has(id) : false;
};
for (const [caseId, want] of Object.entries(golden.cases)) {
  if (only && !only.includes(caseId)) continue;
  if (EXEMPT[caseId]) {
    rows.push({ case: caseId, status: "EXEMPT", note: EXEMPT[caseId] });
    continue;
  }
  let tree = TREES[caseId];
  const corpusId = caseId.startsWith("adv:") ? caseId.split("/").pop() : null;
  if (!tree && corpusId && corpusCases.has(corpusId)) {
    tree = join(WORK, "cases", corpusId);
    rmSync(tree, { recursive: true, force: true });
    mkdirSync(tree, { recursive: true });
    CORPUS.materialiseCase(corpusId, tree);
  }
  // The binding case has no tree: it asks both sides the same question about the
  // attestation encoding, which is the only way to compare it.
  if (caseId === "adv:binding/wrong-deliverable" && golden.binding) {
    const notes = [];
    let ok = true;
    for (const [i, vector] of VECTORS.entries()) {
      const want = golden.binding.vectors[i];
      const got = answerFor(bin, vector);
      const result = compareAnswer(want, got);
      ok = ok && result.ok;
      if (!result.ok) {
        notes.push(
          `${vector.name}: ` +
            result.fields
              .filter((f) => f.status !== "MATCH")
              .map((f) => `${f.name} want ${JSON.stringify(f.expected)} got ${JSON.stringify(f.actual)} [${f.status}]`)
              .join("; ")
        );
      }
    }
    const junkHash = binaryCall(bin, { op: "hash", attestation: JUNK }).hash;
    const junkDecoded = binaryCall(bin, { op: "decode", attestation: JUNK });
    const junkResult = compareAnswer(golden.binding.junk, {
      attestation: JUNK,
      hash: junkHash,
      decode: junkDecoded.deliverable ?? null,
    });
    ok = ok && junkResult.ok;
    if (!junkResult.ok) notes.push(`refused record: ${junkResult.fields.filter((f) => f.status !== "MATCH").map((f) => f.name).join(",")}`);
    rows.push({
      case: caseId,
      status: ok ? "EV-MATCH" : "DIFF",
      note: `${VECTORS.length + 1} vectors (${VECTORS.map((v) => v.name).join(", ")}, refused record): ${ok ? "byte-identical" : notes.join(" | ")}`,
    });
    continue;
  }

  if (!tree || !existsSync(tree)) {
    const why = caseId.startsWith("local:")
      ? "an API-level check, not a tree: it calls the engine directly"
      : "the corpus builds and deletes this tree in-process";
    rows.push({ case: caseId, status: "NO-TREE", note: tree ? "tree not built yet: run run.mjs first" : why });
    continue;
  }
  if (!existsSync(bin)) {
    rows.push({ case: caseId, status: "NO-BIN", note: bin });
    continue;
  }
  const out = join(WORK, `parity-${caseId.replace(/[^a-z0-9]+/gi, "-")}.json`);
  // The two no-sandbox cases are about a host without bwrap. Give the binary the
  // same PATH the harness gives the engine, or the case cannot be reproduced.
  const fakebin = join(WORK, "fakebin");
  const env = /no-bwrap/.test(caseId) ? { ...process.env, PATH: `${fakebin}:${process.env.PATH}` } : process.env;
  rmSync(out, { force: true });
  try {
    const extra = /quick-depth/.test(caseId) ? ["--depth", "quick"] : [];
    if (declaresInstall(caseId)) extra.push("--install");
    execFileSync(bin, ["conformance", "--case", caseId, "--tree", tree, "--out", out, ...extra], { stdio: "pipe", encoding: "utf-8", env });
  } catch (e) {
    rows.push({ case: caseId, status: "DIFF", note: `the binary failed: ${String(e.stderr ?? e.message).split("\n")[0]}` });
    continue;
  }
  if (want.score === null && !want.evidence) {
    rows.push({
      case: caseId,
      status: "N/A",
      note: want.notComparable ?? "the golden has no score and no evidence for this case",
    });
    continue;
  }
  const got = JSON.parse(readFileSync(out, "utf-8"));
  // A measurement commit has to be readable on the runner, and the parity table prints a
  // score and a band. With --metrics the row's own metrics are printed beside it, so a
  // reading like "which venv path did the plan compute, and was it there" does not need a
  // second harness to answer.
  if (argv.includes("--metrics")) {
    console.log(`${caseId} metrics ${JSON.stringify(got.metrics ?? {})}`);
  }
  const failedGates = got.gates.filter((g) => !g.passed).map((g) => g.id);
  const scoreSame =
    want.score === null ||
    (got.verdict.score === want.score && got.band === want.band && JSON.stringify(failedGates) === JSON.stringify(want.failedGates));

  // A case whose check asserts evidence is compared on that evidence. A field
  // the run does not produce is a failure, never a match.
  const evidence = want.evidence ? compareEvidence(want.evidence, got) : null;
  const extra = EXTRA[caseId] ? EXTRA[caseId](got) : [];
  const same = scoreSame && (!evidence || evidence.ok) && extra.length === 0;
  // A binary that declines to score a case the engine scored is a disagreement
  // about whether the case was judgeable, which is worse than a disagreement
  // about the number: name it, and say what the binary refused with, rather than
  // printing null/null and leaving the reader to guess.
  const declined = got.verdict === null || got.verdict === undefined;
  const refusalNote = declined
    ? `the binary declined to score it${Array.isArray(got.refusals) && got.refusals.length ? `: ${got.refusals.map((r) => r.code ?? JSON.stringify(r)).slice(0, 4).join(", ")}` : got.status ? ` (status ${got.status})` : " with no reason given"}`
    : "";
  const scoreNote = declined
    ? refusalNote
    : want.score === null
      ? "no score recorded"
      : `${got.verdict.score}/${got.band}${scoreSame ? "" : ` (golden ${want.score}/${want.band} [${want.failedGates}], got [${failedGates}])`}`;
  // The gate that moved is the whole finding, and its detail is what says why:
  // a bare list of gate ids made a coupling divergence look like a scoring one
  // for a whole round. Only the gates the golden does not have are quoted.
  const moved = got.gates.filter((g) => !g.passed && !want.failedGates.includes(g.id));
  const movedGates = moved.map((g) => `${g.id}: ${String(g.detail ?? "").slice(0, 200)}`).join(" | ");
  // The table has one line per case, and the part that says why is the end of a
  // long detail: the survivor list, the refusal text, the budget it ran out of.
  // Cutting it at 200 columns kept that evidence out of the report twice.
  for (const g of moved) {
    detailLines.push(`${caseId}  ${g.id}\n    ${String(g.detail ?? "").replace(/\n/g, "\n    ")}${g.reason ? `\n    reason: ${String(g.reason).replace(/\n/g, " ")}\n` : ""}`);
  }
  // The commands the binary ran, when the case disagrees. A gate that says a
  // suite did not run is the symptom; the install step that failed is the cause,
  // and it is invisible unless it is printed.
  if (!same && Array.isArray(got.commands)) {
    for (const c of got.commands) {
      const out = String(c.output ?? "").trim().split("\n").slice(-6).join("\n    ");
      detailLines.push(`${caseId}  ran ${c.kind}: ${String(c.cmd).split("\n")[0].slice(0, 90)} -> exit ${c.exit ?? "?"}${out ? `\n    ${out}` : ""}`);
    }
  }
  const evidenceNote = evidence
    ? " | " +
      evidence.fields
        .map((f) => `${f.name}: want ${JSON.stringify(f.expected)}, got ${f.actual === undefined ? "MISSING" : JSON.stringify(f.actual)}${f.status === "MATCH" ? "" : ` [${f.status}]`}`)
        .join("; ")
    : "";
  const extraNote = `${extra.length ? ` | ${extra.join("; ")}` : ""}${movedGates ? ` | ${movedGates}` : ""}`;
  rows.push({
    case: caseId,
    status: same ? (evidence ? "EV-MATCH" : "MATCH") : "DIFF",
    note: `${scoreNote}${evidenceNote}${extraNote}`,
  });
}

// ─── a brief: refused by name, not scored with it ignored ───
//
// The one case the golden cannot hold, because the two engines must not agree on
// it: the TypeScript engine has the criteria matcher, and this binary refuses a
// job that carries a brief so a caller can route to the engine that can judge it.
// A golden value would record a score the binary is required to disagree with.
//
// The check is a pair. The same tree without a brief has to score, so the refusal
// below is the brief's and not the tree's; and the job with a brief has to come
// back 45/inconclusive with no gates and the code a caller routes on, so a pass
// with the brief silently absent cannot be mistaken for a judgement.
const BRIEF_URI = "covenant://brief?v=1&name=parity-brief-refusal";
const BRIEF_HASH = "5d41402abc4b2a76b9719d911017c5925d41402abc4b2a76b9719d911017c592";

/** The good base the corpus uses, materialised here so this case stands alone. */
function briefTree() {
  const dir = join(WORK, "brief-refusal");
  if (existsSync(join(dir, "test", "math.test.js"))) return dir;
  rmSync(dir, { recursive: true, force: true });
  cpSync(join(ROOT, "verifier", "calibration", "fixtures", "failing-tests"), dir, { recursive: true });
  const testPath = join(dir, "test", "math.test.js");
  writeFileSync(testPath, readFileSync(testPath, "utf-8").replace("assert.equal(add(2, 2), 5)", "assert.equal(add(2, 2), 4)"));
  writeFileSync(join(dir, "README.md"), "# case\n\nA real project used as the base for a conformance case.\n");
  return dir;
}

function runBriefCase(extra, tag) {
  const out = join(WORK, `parity-brief-${tag}.json`);
  rmSync(out, { force: true });
  execFileSync(bin, ["conformance", "--case", "brief/refusal", "--tree", briefTree(), "--out", out, ...extra], {
    stdio: "pipe",
    encoding: "utf-8",
  });
  return JSON.parse(readFileSync(out, "utf-8"));
}

if (!only || only.includes("brief/refusal")) {
  if (!existsSync(bin)) {
    rows.push({ case: "brief/refusal", status: "NO-BIN", note: bin });
  } else {
    const problems = [];
    let control = null;
    let refused = null;
    try {
      control = runBriefCase([], "plain");
    } catch (e) {
      problems.push(`the run without a brief failed: ${String(e.stderr ?? e.message).split("\n")[0]}`);
    }
    try {
      refused = runBriefCase(["--brief", BRIEF_URI, "--brief-hash", BRIEF_HASH], "with-brief");
    } catch (e) {
      problems.push(`the run with a brief failed: ${String(e.stderr ?? e.message).split("\n")[0]}`);
    }
    if (control) {
      const codes = (control.refusals ?? []).map((r) => r.code);
      if (!(control.band === "pass" && control.verdict?.score >= 80)) {
        problems.push(`the same tree without a brief did not score: ${control.verdict?.score}/${control.band} [${codes.join(",")}]`);
      }
    }
    if (refused) {
      const codes = (refused.refusals ?? []).map((r) => r.code);
      if (refused.band !== "inconclusive") problems.push(`a job with a brief came back ${refused.band}, want inconclusive`);
      if (refused.verdict?.score !== 45) problems.push(`a job with a brief scored ${refused.verdict?.score}, want 45`);
      if (refused.verdict?.passed) problems.push("a job with a brief carried a passing verdict");
      if ((refused.gates ?? []).length !== 0) problems.push(`a job with a brief reported ${(refused.gates ?? []).length} gate(s), want none`);
      if (!codes.includes("brief_not_supported")) {
        problems.push(`a job with a brief was refused with [${codes.join(",") || "nothing"}], want brief_not_supported`);
      }
    }
    rows.push({
      case: "brief/refusal",
      status: problems.length ? "DIFF" : "REFUSAL",
      note: problems.length
        ? problems.join("; ")
        : `${refused.verdict.score}/${refused.band} brief_not_supported, gates empty; the same tree without a brief scored ${control.verdict.score}/${control.band}`,
    });
  }
}

const counts = rows.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});if (asJson) {
  console.log(JSON.stringify({ bin, rows, counts }, null, 2));
} else {
  const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
  console.log(`parity against ${bin}`);
  console.log("");
  console.log(`${pad("case", 34)} ${pad("status", 9)} note`);
  console.log("-".repeat(120));
  for (const r of rows) console.log(`${pad(r.case, 34)} ${pad(r.status, 9)} ${r.note}`);
  console.log("");
  console.log(Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", "));
  if (detailLines.length) {
    console.log("");
    console.log("what moved, in the gate's own words");
    console.log("-".repeat(120));
    for (const line of detailLines) console.log(line);
  }
}

// Parity is green when every case matched or is accounted for as not comparable.
// N/A is the harness's own verdict on a case the golden cannot compare (no score
// and no evidence): counting it as a failure made a correctly accounted case fail
// the step, which is the same silent-outage shape the corpus exists to catch.
// REFUSAL is the same kind of verdict for the one case the two engines must
// disagree on: the row carries the code and both bands, so the disagreement is
// stated rather than hidden.
// EXEMPT is narrower than any of those and is not a general escape: it comes from
// guards.json, it carries a reason that prints on every run, and it exists only for a
// case whose disagreement is filed. It is green because the step cannot decide the row,
// not because the row agrees - and the reason is what keeps that from being quiet.
process.exitCode = rows.every((r) => ["MATCH", "EV-MATCH", "N/A", "NO-TREE", "REFUSAL", "EXEMPT"].includes(r.status)) ? 0 : 1;
