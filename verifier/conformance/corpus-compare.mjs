#!/usr/bin/env node
/**
 * Compare the binary against the engine on every case the corpus can hand over.
 *
 * parity.mjs works from the recorded golden; this works from the corpus as it is
 * today, so a case added to the matrix is measured without being recorded first.
 * Results are appended to .work/corpus-compare.jsonl, so a run that hits a tool
 * timeout continues where it stopped instead of starting over.
 *
 *   node verifier/conformance/corpus-compare.mjs [--bin PATH] [--only id,id]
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

const done = new Set();
if (existsSync(OUT)) {
  for (const line of readFileSync(OUT, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      done.add(JSON.parse(line).case);
    } catch {
      /* a half-written line from a killed run */
    }
  }
}

const cases = CORPUS.listCases().map((c) => c.id).filter((id) => !only || only.split(",").includes(id));
const rows = [];
for (const id of cases) {
  if (done.has(id)) {
    rows.push(JSON.parse(readFileSync(OUT, "utf-8").split("\n").find((l) => l.includes(`"case":"${id}"`))));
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
    const r = await ENGINE.scoreRepository(tree, { repoUrl: `case:${id}`, install: false });
    engineRow = {
      score: r.score,
      band: r.band,
      failed: (r.gates ?? []).filter((g) => !g.passed).map((g) => g.id),
    };
  } catch (e) {
    engineRow = { error: String(e.message ?? e).split("\n")[0].slice(0, 160) };
  }
  let binRow;
  const out = join(WORK, `${id}.json`);
  rmSync(out, { force: true });
  try {
    execFileSync(bin, ["conformance", "--case", `corpus/${id}`, "--tree", binTree, "--out", out], { stdio: "pipe" });
    const got = JSON.parse(readFileSync(out, "utf-8"));
    binRow = {
      score: got.verdict.score,
      band: got.band,
      failed: got.gates.filter((g) => !g.passed).map((g) => g.id),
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
  const row = { case: id, same, engine: engineRow, binary: binRow };
  appendFileSync(OUT, JSON.stringify(row) + "\n");
  rows.push(row);
}

const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
console.log(`${pad("case", 32)} ${pad("status", 7)} engine / binary`);
console.log("-".repeat(110));
for (const r of rows) {
  const fmt = (x) => (x.error ? `ERR ${x.error.slice(0, 40)}` : `${x.score}/${x.band} [${x.failed.join(",")}]`);
  console.log(`${pad(r.case, 32)} ${pad(r.same ? "MATCH" : "DIFF", 7)} ${fmt(r.engine)} / ${fmt(r.binary)}`);
}
const counts = rows.reduce((m, r) => ({ ...m, [r.same ? "MATCH" : "DIFF"]: (m[r.same ? "MATCH" : "DIFF"] ?? 0) + 1 }), {});
console.log("");
console.log(Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", "), `(${rows.length} cases)`);
