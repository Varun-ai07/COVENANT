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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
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
/**
 * Rows are written here and published to OUT only when the run finishes clean.
 *
 * The rows are appended as they are measured so a long run is not lost to a crash, and that
 * is exactly the problem: a crash between the append and any cleanup leaves a file of
 * plausible readings that a reader has no way to tell from a complete comparison. One host
 * fact produced forty-one such readings. A partial file is therefore a partial file, and the
 * published name only ever holds a run that reached its end.
 */
const OUT_PARTIAL = `${OUT}.partial`;
rmSync(OUT_PARTIAL, { force: true });

/**
 * The cache root both engines share, and the clearing.
 *
 * npm, pip, go, cargo and the wheelhouse all write under one directory in the host's temp
 * dir, and both engines point at it. Score one side and then the other and the second side
 * inherits the first's warm caches: an install that fails cold can pass warm, and a row
 * measured that way says nothing about the tree, because the tree did not fetch anything
 * the second time. That is an ordering dependence in the harness, not a property of either
 * engine, and it is invisible in a row: both sides read the same tree and neither says what
 * state the cache was in.
 *
 * So each side starts cold. The cost is real - an install case fetches twice instead of
 * once - and the row carries it in seconds rather than leaving it to be guessed at.
 */
/**
 * A cache root for one side of one case, created for the run rather than emptied before it.
 *
 * The harness used to clear one fixed root before each side, and that precondition stopped
 * being true the first time a go case installed: go writes its module cache read-only, so
 * the recursive remove could not empty it and threw EACCES. Every row after that one threw
 * too, and forty-one of them were written down as divergences between the engines. None of
 * them was a comparison.
 *
 * A root that was created seconds ago cannot be stale, and cold becomes a property of how
 * the root came to exist rather than of a delete having worked. The sweep afterwards is
 * best-effort: if it fails, the leftover directory is a leftover, not a reading.
 */
function perSideCacheRoot(id, side) {
  try {
    return mkdtempSync(join(tmpdir(), `covenant-cache-${side}-`));
  } catch (e) {
    // A host fact ends the run. It does not become a row, and it does not leave rows behind
    // for someone to read: the rows already written are deleted with it, because a partial
    // set of readings is exactly what a reader would take for the whole comparison. This is
    // the harness half of the rule that a host limitation is never a tree verdict; the
    // engine half is that both engines must be able to report a host limitation at all
    // (todo-01MAVQ3T8B6G7BVSW30GNW6Z47), and neither half closes the other.
    console.error(`HOST FAILURE: could not create a cache root for ${id} (${side}): ${e.message}`);
    try { rmSync(OUT_PARTIAL, { force: true }); } catch { /* nothing to delete */ }
    console.error("No comparison was written: a host failure is not a reading.");
    process.exit(2);
  }
}

/** Remove a root we made, best effort. A failure here cannot reach a score. */
function sweep(root) {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A read-only directory tree left behind is litter. Say nothing, change nothing.
  }
}

/**
 * What a row is allowed to claim, versioned.
 *
 * `same` compares what this number says it compares. A row recorded under an older
 * schema was measured before a field existed, so replaying it would report agreement
 * on something it never looked at - the same trap as the checkpoint that replayed a
 * row from before the C-tree fix and reported DIFF until it was deleted. A stored row
 * from another schema is measured again instead.
 */
// 4: a row now says whether it was compared at all. A row recorded under 3 has no
// `compared` field and would be reused as compared - which is exactly the go-gin row this
// change exists to reclassify - so the version moves and every older row is measured again.
//
// 5: each side now starts from a cold cache root, and the row carries what that cost. A
// row recorded under 4 was measured with the shared cache root in whatever state the other
// side left it, so replaying it would report agreement measured under conditions this run
// no longer uses - the same trap as the schema-3 row that replayed as compared.
//
// 6: the row records the family each side's plan chose. It is not part of `same`, because
// the plans disagree on 36 of 97 trees and a gate that is red on purpose for a third of the
// corpus is a gate people learn to ignore. The divergence is stated in the summary on every
// run instead, green or red, so a MATCH cannot be read as "the plans agree". A row recorded
// under 5 carries no family at all and would under-count that summary, so the version moves.
const ROW_SCHEMA = 6;
const fresh = argv.includes("--fresh");
const head = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
})();
/** The last recorded row per case, and nothing else: a case measured twice is one row. */
const checkpoint = new Map();
if (!fresh && existsSync(OUT)) {
  for (const line of readFileSync(OUT, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row.case === "string" && row.schema === ROW_SCHEMA) checkpoint.set(row.case, row);
    } catch {
      /* a half-written line from a killed run */
    }
  }
}

/**
 * Why a side refused, as one comparable value.
 *
 * A band and a failed-gate list cannot tell agreement from coincidence on an
 * inconclusive row: two engines that both return 45/inconclusive read as MATCH
 * whatever each of them said. The engine carries the reason as `refusalCode` plus a
 * `refusals[]` of {code, detail}; the binary carries `refusals[]` of {code}. Both
 * reduce to the sorted set of codes, joined - empty when neither refused, which is
 * itself a fact worth comparing, because "both scored" and "both shrugged" are not
 * the same agreement.
 */
const reasonOf = (codes) => [...new Set((codes ?? []).filter(Boolean))].sort().join(",");

/**
 * The code that says why a side refused, and the codes that say what its host could
 * not do. Both are recorded; only the first is compared, and the reason is measured
 * rather than assumed.
 *
 * `toolchain_integrity` and `install_namespace_required` are host notices. They were
 * excluded from the compared reason because a row would otherwise read as disagreed
 * when one engine also mentioned the machine. The exclusion was written with an expiry:
 * it existed because the notices sat on the refusals list, and moving them into their
 * own field would let this set go.
 *
 * It cannot go yet, and the measurement says why: with the notices compared, three of
 * three cases read DIFF on a host where the binary files them - assert-nothing-at-volume,
 * empty-directory and python-src-layout - every one a row where both engines agreed on
 * score, band and failed gates and the binary additionally reported
 * `install_namespace_required,toolchain_integrity`. The engine does not file these
 * notices at all: `toolchain_integrity` does not exist in its source. So the exclusion is
 * not the comparison looking away from a disagreement between engines; it is the
 * comparison declining to call one engine's silence a difference until the engine can
 * say the same thing.
 *
 * What retires it: the engine files the same host notices the binary files. Then this
 * set, and the filter below, go in one commit with no other change, and the notice
 * comparison turns on with them. Recorded as its own item.
 */
const NOTICE_CODES = new Set(["toolchain_integrity", "install_namespace_required"]);
const refusalOf = (codes) => reasonOf((codes ?? []).filter((c) => c && !NOTICE_CODES.has(c)));
const noticeOf = (notices) => reasonOf((notices ?? []).map((n) => n && n.code));

/**
 * What a failing side said, in its own words.
 *
 * The row has always carried the score, the band and the failed gate ids, so a DIFF
 * said "build failed" and nothing more. A missing bind, a PATH without the tool, and
 * a command that ran and returned non-zero are three different defects that produce
 * that one line, and the engine already knows which one it was.
 */
const firstFailedDetail = (gates) => {
  const gate = (gates ?? []).find((g) => !g.passed);
  if (!gate) return null;
  const said = String(gate.reason ?? gate.detail ?? "").replace(/\s+/g, " ").trim();
  return said ? `${gate.id}: ${said.slice(0, 200)}` : gate.id;
};

const CASE_META = new Map(CORPUS.listCases().map((c) => [c.id, c]));
/**
 * The cases scored with their dependencies present.
 *
 * Twenty-three cases declare install: true and the comparison has never honoured it, so
 * every one of them has been a row about a tree that never installed. Turning them on is
 * its own item - each needs its dependencies and its honest reading, and a batch that
 * moves twenty rows at once buries the row that change exists to measure. Until then this
 * list is the whole truth about which rows installed, and a row carries both what its
 * case declared and what the run did.
 */
const INSTALL_MODE_CASES = CORPUS.installModeCases();
const cases = CORPUS.listCases().map((c) => c.id).filter((id) => !only || only.split(",").includes(id));
const rows = [];
for (const id of cases) {
  const resumed = checkpoint.get(id);
  if (resumed) {
    rows.push({ ...resumed, fromCheckpoint: true });
    continue;
  }
  // Two trees: a build leaves artefacts behind, and a tree that has already been
  // built is not the tree the other side is asked to score.
  // One input - what the case declares - and one explicit list of the cases scored in
  // that mode. A second per-case field said "no-install" about cases that declared an
  // install and were measured without one, which is the same label as a case that never
  // asked for one; the row carries both facts instead of one ambiguous one. Declared here
  // because the row is built outside the scoring block.
  const wantsInstall = CASE_META.get(id)?.install === true;
  const installed = wantsInstall && INSTALL_MODE_CASES.has(id);
  const tree = join(WORK, `${id}-engine`);
  const binTree = join(WORK, `${id}-bin`);
  for (const t of [tree, binTree]) {
    rmSync(t, { recursive: true, force: true });
    mkdirSync(t, { recursive: true });
  }
  let engineRow;
  // Cold because the root was created for this side of this case, not because a delete
  // worked. A host that cannot make a temporary directory ends the run rather than becoming
  // a row: no comparison is written for a host fact.
  const engineCache = perSideCacheRoot(id, "engine");
  const priorCache = process.env.COVENANT_CACHE_ROOT;
  try {
    CORPUS.materialiseCase(id, tree);
    CORPUS.materialiseCase(id, binTree);
    process.env.COVENANT_CACHE_ROOT = engineCache;
    const engineStart = Date.now();
    // The case says which mode it is scored in, and the row carries it: a tree measured
    // without installing is a different question from one measured with its dependencies,
    // and reading the first as the second is how a workspace chain went unmeasured for a
    // day while its row read MATCH.
    const r = await ENGINE.scoreRepository(tree, { repoUrl: `case:${id}`, install: installed });
    engineRow = {
      score: r.score,
      band: r.band,
      failed: (r.gates ?? []).filter((g) => !g.passed).map((g) => g.id),
      // What the build output was evidence of: a compiler diagnostic or a wall.
      // Not defaulted to "none": a missing field means the engine did not record one,
      // and "none" is a claim that the build passed. Five rows read MATCH-adjacent for an
      // afternoon because an absent value was spelled as a passing one.
      diagnostic: String(r.metrics?.build_diagnostic ?? "unrecorded"),
      reason: refusalOf([r.refusalCode, ...(r.refusals ?? []).map((x) => x.code)]),
      notices: noticeOf(r.notices),
      noticeCodes: (r.notices ?? []).map((n) => n && n.code).filter(Boolean),
      // The refusals this side filed, kept apart from the notices: a notice is what the host
      // could not prove, a refusal is what it could not do. Only the second says the run was
      // made incomparable, and the binary files it only when an install step ran and the run
      // had no namespace.
      refusalCodes: [r.refusalCode, ...(r.refusals ?? []).map((x) => x.code)].filter(Boolean),
      why: firstFailedDetail(r.gates),
      // What this side's plan decided the tree is. Not defaulted to a family: a run that
      // never planned a test command has no family, and "unrecorded" is the honest value.
      family: String(r.metrics?.plan_family ?? "unrecorded"),
      seconds: Math.round((Date.now() - engineStart) / 100) / 10,
    };
  } catch (e) {
    engineRow = { error: String(e.message ?? e).split("\n")[0].slice(0, 160) };
  } finally {
    if (priorCache === undefined) delete process.env.COVENANT_CACHE_ROOT;
    else process.env.COVENANT_CACHE_ROOT = priorCache;
    sweep(engineCache);
  }
  let binRow;
  const out = join(WORK, `${id}.json`);
  rmSync(out, { force: true });
  const binCache = perSideCacheRoot(id, "binary");
  try {
    const binStart = Date.now();
    execFileSync(bin, ["conformance", "--case", `corpus/${id}`, "--tree", binTree, "--out", out, ...(installed ? ["--install"] : [])], { stdio: "pipe", env: { ...process.env, COVENANT_CACHE_ROOT: binCache } });
    const got = JSON.parse(readFileSync(out, "utf-8"));
    binRow = {
      score: got.verdict.score,
      band: got.band,
      failed: got.gates.filter((g) => !g.passed).map((g) => g.id),
      diagnostic: String(got.metrics?.build_diagnostic ?? "unrecorded"),
      reason: refusalOf((got.refusals ?? []).map((x) => x.code)),
      notices: noticeOf(got.notices),
      noticeCodes: (got.notices ?? []).map((n) => n && n.code).filter(Boolean),
      refusalCodes: (got.refusals ?? []).map((x) => x.code).filter(Boolean),
      why: firstFailedDetail(got.gates),
      family: String(got.metrics?.plan_family ?? "unrecorded"),
      seconds: Math.round((Date.now() - binStart) / 100) / 10,
    };
  } catch (e) {
    binRow = { error: String(e.stderr ?? e.message).split("\n")[0].slice(0, 160) };
  } finally {
    sweep(binCache);
  }
  // A host that cannot sandbox cannot install, and the binary needs a namespace to try:
  // on such a host the two sides are not measuring the same thing on any install-dependent
  // row, and comparing their scores would be a verdict about the host reported as a verdict
  // about the tree. Such a row is not compared rather than diffed - a KNOWN_DIFF says "these
  // disagree and we accept it", which would be the wrong sentence for a comparison that
  // could not be made.
  // The refusal, not the notice. The binary files the notice on every scored run - it is one
  // of the two things it cannot prove - so keying on it made every row incomparable and the
  // comparison empty. The refusal is filed only when an install step ran and the run had no
  // namespace, which is the host fact: this machine could not unshare.
  const couldNotInstall = (x) => (x.refusalCodes ?? []).includes("install_namespace_required");
  const blocked = [engineRow, binRow].filter(couldNotInstall);
  // The second half of the host condition, and the one that decides a row like
  // python-install-escape on a runner that cannot sandbox: one side's install lane RAN and
  // failed, while the other side's could not run at all for want of a namespace. The two are
  // then in different states because of the host, not because of the tree, and comparing
  // them reports a verdict about the machine as a divergence between engines.
  //
  // Narrow on purpose. The notice alone is not the condition: the binary files
  // install_namespace_required on every scored run, so keying on it would make the whole
  // comparison empty - which is the note above, and it still holds. What makes a row
  // incomparable is the ASYMMETRY: one side refused the install with
  // dependency_install_failed while the other could not attempt it. A row where both sides
  // installed, or where neither did, is compared as before.
  const noticeNamespace = (x) => (x.noticeCodes ?? []).includes("install_namespace_required");
  // Asymmetry, not merely presence: if BOTH sides refused the install then they agree about
  // what happened and the row is compared as before. It is only when one side refused and
  // the other never attempted it that the host, not the tree, is the difference.
  const installFailed = (x) => (x.refusalCodes ?? []).includes("dependency_install_failed");
  const installLanesDisagree =
    !!engineRow &&
    !!binRow &&
    ((installFailed(engineRow) && !installFailed(binRow) && noticeNamespace(binRow)) ||
      (installFailed(binRow) && !installFailed(engineRow) && noticeNamespace(engineRow)));
  const notComparedReason = blocked.length
    ? `${blocked.length === 2 ? "both sides" : blocked[0] === engineRow ? "the engine" : "the binary"} could not install on this host (install_namespace_required), so the two sides were not measuring the same thing`
    : installLanesDisagree
      ? "one side's install ran and failed while the other could not attempt it for want of an install namespace (this host cannot sandbox), so the two sides were not measuring the same thing in this mode"
      : null;
  const compared = !notComparedReason;
  // null rather than false when the row was not compared: a consumer that reads `same` alone
  // would take false for a divergence, and a row that was never compared is not one.
  const same = !compared
    ? null
    : !engineRow.error &&
      !binRow.error &&
      engineRow.score === binRow.score &&
      engineRow.band === binRow.band &&
      JSON.stringify(engineRow.failed) === JSON.stringify(binRow.failed) &&
      // A MATCH on a failing build says what agreed: both engines saw a compiler
      // diagnostic, or both hit a wall. Without this the two read identically.
      engineRow.diagnostic === binRow.diagnostic &&
      // And a MATCH on a refusal says the two agreed on why. Both conditions are needed:
      // a build diagnostic and a refusal reason are different questions about the same row,
      // and either one alone lets a row agree on one and disagree on the other.
      engineRow.reason === binRow.reason;
  const row = { schema: ROW_SCHEMA, case: id, install: wantsInstall, mode: installed ? "install" : "no-install", cache: "cold-per-side", same, compared, notComparedReason, engine: engineRow, binary: binRow, recordedAt: new Date().toISOString(), head };
  appendFileSync(OUT_PARTIAL, JSON.stringify(row) + "\n");
  rows.push(row);
}

const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
const source = (r) => {
  if (!r.fromCheckpoint) return "fresh";
  const when = r.recordedAt ? r.recordedAt.slice(0, 16).replace("T", " ") : "undated";
  const at = r.head ? (r.head === head ? `${r.head} (same commit)` : `${r.head} (different commit)`) : "unrecorded commit";
  return `REPLAY ${when} @${r.head ?? "?"} ${r.head === head ? "(same commit)" : "(other commit)"}`;
};
// The one line a reader needs before the table, derived from the rows rather than
// asserted here. A row carries install_namespace_required when an engine scored it without
// an install namespace; on a runner that cannot sandbox that is most of them, and a green
// there is a weaker claim than the same green on a host that can - the dependencies were
// fetched and installed with no namespace. Printing the count is what makes that difference
// legible instead of remembered, and it is what the CI sandbox item asked for: not "this
// runner cannot sandbox" as a claim about the host, but "N of M rows in this run were
// scored without an install namespace", which is what the run itself can prove.
const withoutNamespace = rows.filter((r) =>
  [r.engine, r.binary].some((side) => (side?.noticeCodes ?? []).includes("install_namespace_required")),
).length;
console.log(
  withoutNamespace === 0
    ? `install namespace: every one of ${rows.length} rows was scored with one`
    : `install namespace: this runner cannot sandbox, and ${withoutNamespace} of ${rows.length} rows were scored without an install namespace - a green here is not the same claim as the same green on a host that can`,
);
console.log("");
console.log(`${pad("case", 32)} ${pad("status", 7)} ${pad("source", 52)} engine / binary`);
console.log("-".repeat(150));
for (const r of rows) {
  const fmt = (x) =>
    x.error
      ? `ERR ${x.error.slice(0, 40)}`
      : `${x.score}/${x.band} [${x.failed.join(",")}]${x.reason ? ` ${x.reason}` : " -"}${x.notices ? ` +${x.notices}` : ""}`;
  const status = r.compared === false ? "NOT CMP" : r.same ? "MATCH" : "DIFF";
  // The wall clock is the price of the cold cache, printed beside the row it was paid on.
  // An install case fetches twice now, and a reader who cannot see that cost will read it
  // as a regression the first time the job gets slower.
  const clock = r.engine?.seconds != null || r.binary?.seconds != null
    ? ` (engine ${r.engine?.seconds ?? "?"}s / binary ${r.binary?.seconds ?? "?"}s)`
    : "";
  // Only when the plans disagree: printing the family on every row would bury the rows where
  // it is the reason the row is not a MATCH.
  const family = r.engine?.family && r.binary?.family && r.engine.family !== r.binary.family
    ? ` family ${r.engine.family}/${r.binary.family}`
    : "";
  console.log(`${pad(r.case, 32)} ${pad(status, 7)} ${pad(source(r), 56)} ${fmt(r.engine)} / ${fmt(r.binary)}${family}${clock}`);
  // A DIFF, or a row where either side refused, prints why in each side's own words.
  // A row that only says "build failed" cannot be diagnosed from the table.
  const why = (x) => [x.reason ? `[${x.reason}]` : "", x.why ?? ""].filter(Boolean).join(" ");
  if (r.compared === false) console.log(`${" ".repeat(34)}not compared: ${r.notComparedReason}`);
  if (!r.same || r.engine.reason || r.binary.reason) {
    if (why(r.engine)) console.log(`${" ".repeat(34)}engine: ${why(r.engine).slice(0, 220)}`);
    if (why(r.binary)) console.log(`${" ".repeat(34)}binary: ${why(r.binary).slice(0, 220)}`);
  }
}
const statusOf = (r) => (r.compared === false ? "NOT COMPARED" : r.same ? "MATCH" : "DIFF");
const counts = rows.reduce((m, r) => ({ ...m, [statusOf(r)]: (m[statusOf(r)] ?? 0) + 1 }), {});
const replayed = rows.filter((r) => r.fromCheckpoint);
// A row with no recorded commit is not "recorded at a different commit": the truth is
// that its commit is unknown, and the row's own column already says `@?`. Counting the
// two together would make the summary - the line a person pastes into a PR body -
// disagree with the row it summarises.
const replayedUnknown = replayed.filter((r) => !r.head);
const replayedOther = replayed.filter((r) => r.head && r.head !== head);
console.log("");
console.log(Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", "), `(${rows.length} cases)`);
// What the two plans decided, stated on every run and never folded into the match count.
//
// A green here means the scores agree. It has never meant the two engines read the tree the
// same way, and until this line existed nothing said so: the plans classify 36 of 97 trees
// differently, and a reader of "97 MATCH" would reasonably have concluded otherwise. The
// line is printed whether the gate passes or fails, because the number it reports is not a
// verdict about the change - it is a standing fact about the two engines.
{
  const pairs = new Map();
  for (const r of rows) {
    if (r.compared === false) continue;
    // A row where either side errored has no plan to compare, and counting it as agreement
    // is the vacuous pass this line exists to prevent.
    if (r.engine?.error || r.binary?.error) continue;
    const e = r.engine?.family ?? "unrecorded";
    const b = r.binary?.family ?? "unrecorded";
    if (e === b) continue;
    pairs.set(`${e}/${b}`, (pairs.get(`${e}/${b}`) ?? 0) + 1);
  }
  const divergent = [...pairs.values()].reduce((a, b) => a + b, 0);
  const said = [...pairs.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k} ${v}`).join(", ");
  console.log(
    divergent === 0
      ? "plans: every row's two plans chose the same family"
      : `plans classified ${divergent} of ${rows.length} trees differently: ${said} - the scores above agree; the plans do not`,
  );
}
// Said once, where a reader of the summary sees it: this runner cannot sandbox, so every
// install-dependent row here is a comparison that could not be made. The count is the number
// of rows that statement is about.
const notCompared = rows.filter((r) => r.compared === false).length;
if (notCompared) {
  console.log(
    `this runner cannot sandbox: ${notCompared} of ${rows.length} rows carried install_namespace_required on at least one side and were not compared - a green here is a green about the rows that were`,
  );
}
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

// The run reached its end, so its rows become the published file. Everything above this line
// could still have been a partial comparison; nothing below it can.
if (existsSync(OUT_PARTIAL)) renameSync(OUT_PARTIAL, OUT);
