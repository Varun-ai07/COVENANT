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
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The corpus exposes its own materialisation, so the binary scores exactly the
// tree the matrix scores rather than a copy that can drift.
const CORPUS = await import(join(dirname(fileURLToPath(import.meta.url)), "..", "calibration", "adversarial", "run.mjs"));
const corpusCases = new Set(CORPUS.listCases().map((c) => c.id));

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

/** The trees the harness leaves on disk, by case id. */
const TREES = {
  "local:quick-depth": join(HERE, ".work", "local-quick-depth"),
  "local:no-bwrap-inprocess": join(HERE, ".work", "local-no-bwrap"),
  "local:python-path-dependency": join(HERE, ".work", "local-python-path-dependency"),
  "local:committed-node-modules": join(HERE, ".work", "local-committed-node-modules"),
  "local:committed-node-modules-nested": join(HERE, ".work", "local-committed-node-modules-nested", "deliverable"),
  "local:fake-runner-summary": join(HERE, ".work", "local-fake-runner-summary"),
  "local:silent-runner": join(HERE, ".work", "local-silent-runner"),
};

const rows = [];
for (const [caseId, want] of Object.entries(golden.cases)) {
  let tree = TREES[caseId];
  const corpusId = caseId.startsWith("adv:") ? caseId.split("/").pop() : null;
  if (!tree && corpusId && corpusCases.has(corpusId)) {
    tree = join(HERE, ".work", "cases", corpusId);
    rmSync(tree, { recursive: true, force: true });
    mkdirSync(tree, { recursive: true });
    CORPUS.materialiseCase(corpusId, tree);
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
  const out = join(HERE, ".work", `parity-${caseId.replace(/[^a-z0-9]+/gi, "-")}.json`);
  // The two no-sandbox cases are about a host without bwrap. Give the binary the
  // same PATH the harness gives the engine, or the case cannot be reproduced.
  const fakebin = join(HERE, ".work", "fakebin");
  const env = /no-bwrap/.test(caseId) ? { ...process.env, PATH: `${fakebin}:${process.env.PATH}` } : process.env;
  rmSync(out, { force: true });
  try {
    const extra = /quick-depth/.test(caseId) ? ["--depth", "quick"] : [];
    execFileSync(bin, ["conformance", "--case", caseId, "--tree", tree, "--out", out, ...extra], { stdio: "pipe", encoding: "utf-8", env });
  } catch (e) {
    rows.push({ case: caseId, status: "DIFF", note: `the binary failed: ${String(e.stderr ?? e.message).split("\n")[0]}` });
    continue;
  }
  if (want.score === null) {
    rows.push({ case: caseId, status: "N/A", note: "the golden has no score for this case: its check reports evidence, not a number" });
    continue;
  }
  const got = JSON.parse(readFileSync(out, "utf-8"));
  const failedGates = got.gates.filter((g) => !g.passed).map((g) => g.id);
  const same = got.verdict.score === want.score && got.band === want.band && JSON.stringify(failedGates) === JSON.stringify(want.failedGates);
  rows.push({
    case: caseId,
    status: same ? "MATCH" : "DIFF",
    note: same ? `${got.verdict.score}/${got.band}` : `golden ${want.score}/${want.band} [${want.failedGates}], got ${got.verdict.score}/${got.band} [${failedGates}]`,
  });
}

const counts = rows.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});
if (asJson) {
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
}

// Parity is green only when every case matched and none is unaccounted for.
process.exitCode = rows.every((r) => r.status === "MATCH") ? 0 : 1;
