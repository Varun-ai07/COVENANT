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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, appendFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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
/**
 * Where the run publishes its rows.
 *
 * Default: the durable record. `--out` sends a run somewhere else, which is what lets a filtered
 * run publish at all: the guard below refuses to replace the durable record from a --only run, so
 * a test that wants to read a published file gives the run a path of its own.
 */
const DURABLE_OUT = join(WORK, "corpus-compare.jsonl");
const outFlag = flag("out", "");
const OUT = outFlag ? resolve(outFlag) : DURABLE_OUT;
/**
 * A path as the filesystem sees it: the real directory, then the name.
 *
 * resolve() only makes a path absolute and normalises it, so a symlinked parent directory reaches
 * the durable record by a different string - measured: with --out through a symlink into WORK the
 * rename replaced the record and it went from the whole corpus to one filtered case. realpathSync
 * is used, and its native form, because the harness has to run on case-insensitive volumes too
 * where two spellings are one file - and that only helps if the whole path is asked about, not
 * just the directory: on APFS or NTFS, CORPUS-COMPARE.JSONL is the record, and so is a name with
 * a trailing dot or space that Windows strips. So the full path is resolved when it exists, and
 * only a path that does not exist yet is split into its real directory and its name. A directory
 * that does not exist is a path this run cannot publish to, so the throw from the fallback is
 * the right refusal rather than something to catch.
 *
 * The case folding is realpath's documented behaviour on the platform, not something this
 * repo's CI exercises: its runners are case-sensitive, so the half of this guarantee that
 * matters on APFS and NTFS is the platform's, and only the rest is measured here.
 */
const canonical = (path) => {
  const full = resolve(path);
  try {
    return realpathSync.native(full);
  } catch {
    return join(realpathSync.native(dirname(full)), basename(full));
  }
};

// A path of its own is a path of its own: pointing --out at the durable record would let the two
// rules together - a filtered run may publish when given a path, a run given a path publishes -
// replace the record from a --only run, which is the truncation the guard exists to prevent,
// reached by naming the path. And the harness's own files in WORK are not publication targets
// either: a run that renamed its rows over .lock would eat the lock on the way out.
if (outFlag) {
  const target = canonical(OUT);
  const reserved = [DURABLE_OUT, `${DURABLE_OUT}.partial`, join(WORK, ".lock")].map(canonical);
  if (reserved.includes(target)) {
    throw new Error(
      `--out ${OUT} is a file this harness owns (${target}); a run may publish the durable record only by measuring the whole corpus, and may not replace the lock or a partial file, so give --out a path of its own`,
    );
  }
}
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
// 7: the row says what the install did, in one of five states, and each side carries the
// three numbers that state is derived from - planned, attempted, ran. Under 6 a row said
// only whether the case asked for an install, so a row whose install never ran and a row
// whose three steps all exited 0 read the same, and the install-namespace notice was filed
// on both. The counts are per side because a single number would have to pick an engine,
// and the plans do not always agree; `same` gains one term, that both sides' succeeded-step
// count is equal or one of them did not report. A row recorded under 6 carries no install
// numbers at all and would be replayed as evidence about a field it never measured, so the
// version moves and every older row is measured again.
// 8: each side carries what the suite reported (`executed`) beside what the comparison counted
// (`credited`). They differ exactly where a declaration was refused: hatch-missing-file runs
// four tests, all pass, and credits none, and a row showing only the credited number says
// nothing ran. `same` compares the CREDITED count - two engines that ran four and credited
// none agree, and a row where one credits four and the other none must not read MATCH because
// their executed numbers happen to match. A row recorded under 7 carries neither number, so
// the version moves and every older row is measured again.
// 9: each side carries where its credited count came from - `events`, `summary`, `discarded`
// or `none`. Without it a fallback that produces the same number as the events makes a broken
// evidence path indistinguishable from a working one, which is the defect the pytest plugin
// exists to fix and would otherwise hide. A row recorded under 8 carries no provenance, so the
// version moves and every older row is measured again.
const ROW_SCHEMA = 9;
const fresh = argv.includes("--fresh");
const head = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
})();
/**
 * The last recorded row per case AND per mode, and nothing else: a case measured twice is
 * one row.
 *
 * The mode is part of the key because it is part of the measurement. A row recorded in
 * no-install mode says what a tree scored without its dependencies; replaying it as an
 * install-mode row would report a comparison about an install that never happened - the
 * same defect as the schema-3 row that replayed as compared, and the same defect as the
 * row from before the C-tree fix. The flag is in the key so it cannot happen by accident.
 */
const checkpoint = new Map();
const checkpointKey = (id, mode) => `${id}|${mode}`;
if (!fresh && existsSync(OUT)) {
  for (const line of readFileSync(OUT, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row.case === "string" && row.schema === ROW_SCHEMA && typeof row.mode === "string") {
        checkpoint.set(checkpointKey(row.case, row.mode), row);
      }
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
 * A count a side reported, or null when it reported none.
 *
 * Not defaulted to 0: "this side installed no steps" and "this side did not say" are
 * different facts, and the second one is what a side that errored or an engine that does
 * not publish the number says. Defaulting it would make an unreported install read as a
 * successful install of nothing.
 */
const countOrNull = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * What one side's install did, in one of five states.
 *
 * Derived from three numbers the side publishes - planned, attempted, ran - plus the one
 * notice that says the host refused a step a namespace. Asserted nowhere, because a field
 * someone sets is a field someone can set wrongly; the counts are the evidence and this is
 * the reading.
 *
 *   none      the plan carried no install step, so there was nothing to install
 *   skipped   the case asked for its dependencies and this run was not allowed to fetch them
 *   passed    every planned step ran and exited 0
 *   failed    a step ran and did not succeed - the tree's install script, or the network
 *   blocked   a step the plan carried never ran: the host would not give it a namespace, or
 *             the loop stopped before invoking it. The second half is the verifier's own
 *             machinery and it is the reason this is not folded into `failed`.
 *
 * `failed` and `blocked` are the two the row used to merge, and they deserve different
 * sentences: one is a finding about the tree, the other about the machine it ran on.
 */
const installStateOf = (side, { asked, mode }) => {
  if (!side || side.error) return null;
  if (mode === "no-install") return asked ? "skipped" : "none";
  const planned = side.installPlanned;
  const attempted = side.installAttempted;
  const ran = side.installSteps;
  if (planned === null || attempted === null || ran === null) return null;
  if (planned === 0) return "none";
  if ((side.noticeCodes ?? []).includes("install_namespace_required")) return "blocked";
  if (attempted < planned) return "blocked";
  if (ran < attempted) return "failed";
  return "passed";
};
/**
 * The row's state when the two sides are read together, worst first.
 *
 * A row has one state only when the sides agree; when they do not, the row carries the
 * worse of the two and `skew` names both, because a row that says "passed" while one engine
 * could not run its install is the reading this whole change exists to stop.
 */
const INSTALL_STATE_ORDER = ["blocked", "failed", "skipped", "passed", "none"];
const rowInstallState = (engineState, binaryState) => {
  if (!engineState) return binaryState;
  if (!binaryState) return engineState;
  if (engineState === binaryState) return engineState;
  return INSTALL_STATE_ORDER.find((s) => s === engineState || s === binaryState) ?? engineState;
};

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

/**
 * One case at a time on this host, and the reason is measured rather than cautious.
 *
 * Four concurrent sandboxed commands from four processes are safe here. Eight are not: bwrap
 * fails to create a namespace, and the rows that hit it fall fifty to eighty points for
 * reasons that have nothing to do with the trees. Two corpora run in parallel on this host
 * did not corrupt anything - they took a fifty-minute run past an hour - but the margin
 * between contention and false fails is not one worth discovering by accident.
 *
 * The lock is a file because the two invocations are separate processes, often in different
 * terminals, and a file is the only thing they share. It carries who holds it so a refusal
 * can name them, and it is removed on the way out and on SIGINT/SIGTERM so a Ctrl-C does not
 * leave the next run blocked. A SIGKILL cannot be caught, which is why staleness is decided
 * by asking the process whether it is alive: without that, the first kill -9 makes someone
 * delete the lock as a reflex and the lock is gone for good.
 */
const LOCK = join(WORK, ".lock");
const startedAt = new Date().toISOString();
/**
 * This run's identity, and the only thing that makes a lock ours to remove.
 *
 * A pid is not an identity: pids are reused, so a lock left behind by a killed run can name
 * a pid that a later, unrelated process now owns, and an unguarded "remove the file" then
 * drops a lock a live run is holding. The token is written by the run that takes the lock
 * and compared before anything is removed or rewritten. It is portable, where /proc is
 * Linux-only and this harness has to run on macOS and Windows too.
 */
const runToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
/**
 * The heartbeat, and the staleness it decides.
 *
 * The holder rewrites the lock while it works, so its mtime is a liveness signal that
 * survives a SIGKILL, a reused pid and a host where the pid cannot be asked. A lock whose
 * mtime is older than the longest a case can take is stale whatever its pid says, because a
 * live holder would have rewritten it. The window is several times the longest case measured
 * on this host (build-hangs, about eight minutes), so a live run cannot be declared stale
 * between two beats.
 */
const HEARTBEAT_MS = 30_000;
/**
 * The longest a single case may run before the harness kills it.
 *
 * This is what makes the staleness bound enforced rather than observed. execFileSync blocks the
 * event loop, so no heartbeat can fire while a case runs; without a timeout the case could hold a
 * lock whose mtime ages past STALE_MS while the holder is alive and behaving as designed, and a
 * second run would rightly declare it stale. The timeout below bounds the blocking, and STALE_MS
 * is set above it plus a margin, so a live run can no longer be replaced however long a step runs.
 * Twenty minutes is well above the longest case measured here (build-hangs, about eight). A
 * synchronous step on the engine half is bounded by its own per-command timeout rather than by
 * this one - the install lane is the longest of them at INSTALL_TIMEOUT_MS - which is why the
 * staleness window is derived from both.
 */
const CASE_TIMEOUT_MS = 20 * 60_000;
/**
 * The engine half's install lane, which runs through spawnSync and so blocks the event loop
 * exactly as the binary half does. The number lives in mcp/src/lib/verify.ts and is repeated
 * here because this script cannot import a TypeScript module; keep the two in step, and note
 * that STALE_MS is derived from it, so a change there moves this bound rather than leaving it
 * six minutes short.
 */
const INSTALL_TIMEOUT_MS = 240_000;
/**
 * The two numbers must be equal, and the harness refuses to start if they are not.
 *
 * A copy with a comment beside it is still a copy: raise the install timeout in verify.ts and
 * this file keeps 240s, the margin the staleness window is computed from is silently gone, and
 * the comment still says the bound is derived. So the value is read out of verify.ts on every
 * run and compared, and the person who moves it sees the failure here rather than a lock that
 * ages while a live run holds it.
 */
{
  const verifyTs = join(HERE, "..", "..", "mcp", "src", "lib", "verify.ts");
  // Exactly one declaration, anchored at the start of a line. An unanchored, comment-blind match
  // is made to pass by the most ordinary edit there is: comment out the old declaration, write a
  // new one, and the first thing that looks like a declaration is the old number.
  const found = [...readFileSync(verifyTs, "utf-8").matchAll(/^[ \t]*const INSTALL_TIMEOUT_MS\s*=\s*([0-9_]+)/gm)];
  if (found.length !== 1) {
    throw new Error(
      `INSTALL_TIMEOUT_MS is declared ${found.length} time(s) in ${verifyTs}; the staleness window is derived from exactly one declaration, so this harness cannot compute a bound`,
    );
  }
  const theirs = Number(found[0][1].replace(/_/g, ""));
  if (theirs !== INSTALL_TIMEOUT_MS) {
    throw new Error(
      `INSTALL_TIMEOUT_MS is ${theirs} in verify.ts and ${INSTALL_TIMEOUT_MS} here; the staleness window (CASE_TIMEOUT_MS + INSTALL_TIMEOUT_MS + 10 minutes) is derived from both, so they must agree`,
    );
  }
}
/**
 * How long a lock may go unrewritten before another run may replace it.
 *
 * The interval above is not the guarantee. The harness runs each side's case through
 * execFileSync, which blocks the event loop for the whole case, so no timer can fire while a
 * step is running: the honest statement is "beats every thirty seconds except while a
 * synchronous step runs", and the number that matters is the longest single step, not the
 * longest case. The lock is therefore also rewritten the moment a case returns, which bounds
 * staleness to one case, and this margin is set well above the longest case measured on this
 * host (build-hangs, about eight minutes) rather than just above the interval.
 */
// The worst gap between two writes: one beat at the top of a case, then the engine half's
// install lane (INSTALL_TIMEOUT_MS) and the binary half (CASE_TIMEOUT_MS) with no beat possible
// in between. Ten minutes of margin on top, so the window holds even if a step runs to its
// limit - and it moves with either number rather than resting on one of them.
const STALE_MS = CASE_TIMEOUT_MS + INSTALL_TIMEOUT_MS + 10 * 60_000;
/** What the lock did, printed with the other coverage lines rather than left to be inferred. */
const lockCounters = { staleReplaced: 0, forceUnlocked: 0, foreignRefusals: 0, beats: 0 };
const takenAtMs = Date.now();
const readLock = () => {
  try {
    return JSON.parse(readFileSync(LOCK, "utf-8"));
  } catch {
    return null;
  }
};
const lockIsOurs = () => readLock()?.token === runToken;
/** Take it exclusively; every later call rewrites it with the case in progress. */
const writeLock = (current, exclusive = false) =>
  writeFileSync(
    LOCK,
    JSON.stringify(
      { pid: process.pid, token: runToken, startedAt, head, case: current, heartbeatAt: new Date().toISOString() },
      null,
      2,
    ),
    exclusive ? { flag: "wx" } : {},
  );
/**
 * Why this lock cannot be honoured, or null when it can.
 *
 * Alive and fresh means honour it. Either one dead means replace it, and the answer says
 * which, so a reader can tell "that run died" from "that run stopped beating".
 */
const whyStale = (held) => {
  let age;
  try {
    age = Date.now() - statSync(LOCK).mtimeMs;
  } catch {
    return "it disappeared while it was being read";
  }
  if (!Number.isFinite(age) || age > STALE_MS) {
    // Not "a live run rewrites it every 30 seconds": that was true only between cases. What is
    // true is that a live run rewrites it every 30 seconds except while a case is running, and a
    // case cannot run longer than CASE_TIMEOUT_MS - which is why the bound holds.
    return `its heartbeat is ${Math.round(age / 60000)} minutes old, and a live run rewrites it every ${HEARTBEAT_MS / 1000} seconds except while a case runs, for at most ${Math.round((CASE_TIMEOUT_MS + INSTALL_TIMEOUT_MS) / 60000)} minutes of step time inside a ${Math.round(STALE_MS / 60000)}-minute window`;
  }
  const pid = Number(held?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return "it records no usable pid";
  try {
    process.kill(pid, 0);
  } catch (e) {
    // ESRCH is the only answer that means "not running". EPERM means it is running and we
    // may not signal it, which is still a live holder.
    if (e.code === "ESRCH") return `pid ${pid} is no longer running`;
  }
  return null;
};
const takeLock = () => {
  const force = argv.includes("--force-unlock");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeLock(cases[0] ?? null, true);
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const held = readLock();
      const stale = whyStale(held);
      if (!stale && !force) {
        console.error(
          `another corpus run holds ${LOCK}: pid ${held?.pid}, started ${held?.startedAt ?? "at an unrecorded time"}, at ${held?.head ?? "an unrecorded commit"}, on case ${held?.case ?? "unrecorded"}.`,
        );
        console.error(
          "This harness runs one case at a time on purpose: four concurrent sandboxed commands from four processes are measured safe on this host, and eight produced namespace failures and fifty to eighty point false fails about trees that were fine. Let that run finish. If it is gone, pass --force-unlock rather than deleting the file by hand, so the next reader knows the lock was taken deliberately.",
        );
        process.exit(1);
      }
      console.log(
        force && !stale
          ? `--force-unlock: replacing a lock held by live pid ${held?.pid}, started ${held?.startedAt ?? "at an unrecorded time"}`
          : `replaced a stale lock: ${stale} (pid ${Number(held?.pid) || "unknown"}, started ${held?.startedAt ?? "at an unrecorded time"})`,
      );
      if (force && !stale) lockCounters.forceUnlocked += 1;
      else lockCounters.staleReplaced += 1;
      try {
        rmSync(LOCK, { force: true });
      } catch {}
    }
  }
  throw new Error(`could not take ${LOCK} after replacing a stale one`);
};
/**
 * The one release path, and it removes only a lock this run wrote.
 *
 * It used to be an unconditional rmSync called from three places: the SIGINT/SIGTERM
 * handler, the exit handler and the end of the run. Any of the three could delete a lock
 * another run had taken in between - a run that finished while a second was starting, or a
 * signal that arrived after the lock had been replaced - and the second run then ran
 * unlocked, which is the contention the lock exists to prevent.
 */
const releaseLock = () => {
  const held = readLock();
  if (held === null) return;
  if (held.token !== runToken) {
    lockCounters.foreignRefusals += 1;
    console.error(
      `not removing ${LOCK}: it belongs to pid ${held?.pid ?? "unknown"} started ${held?.startedAt ?? "at an unrecorded time"}, not to this run (pid ${process.pid})`,
    );
    return;
  }
  try {
    rmSync(LOCK, { force: true });
    // Said out loud rather than left to be inferred from a zero exit: on CI the release path is
    // never exercised by a second run, so this line is the only evidence a reader gets that the
    // lock a run took is the lock it gave back.
    //
    // A missing line is not evidence of a missing release. This runs from the exit handler, and on
    // Windows a pipe write there is not synchronous, so the line can be dropped on the way out.
    // The counters line printed with the coverage block is the durable evidence; this one is a
    // convenience.
    console.log(`lock: released by this run after ${Math.round((Date.now() - takenAtMs) / 1000)}s`);
  } catch {}
};
takeLock();
// The heartbeat that keeps the mtime fresh while a case runs, and stops the moment the lock
// is no longer ours: a run that has lost its lock must not keep writing to it.
let currentCase = cases[0] ?? null;
const heartbeat = setInterval(() => {
  if (!lockIsOurs()) {
    clearInterval(heartbeat);
    console.error(`stopped the lock heartbeat: ${LOCK} is no longer held by this run`);
    return;
  }
  try {
    writeLock(currentCase);
    lockCounters.beats += 1;
  } catch {}
}, HEARTBEAT_MS);
heartbeat.unref();
for (const sig of ["SIGINT", "SIGTERM"]) {
  // One release path: process.exit runs the exit handler below, which is the only caller of
  // releaseLock. Calling it here as well gave the lock two owners of its lifetime.
  process.on(sig, () => process.exit(130));
}
// A throw anywhere below leaves by way of this, so a failed run does not block the next one.
process.on("exit", releaseLock);

/**
 * One line for a side that did not produce a row.
 *
 * Keyed on the code and the signal before the stderr, because a killed child's stderr is an
 * empty Buffer: truthy, so `e.stderr ?? e.message` yielded the empty string and the row read as
 * an ordinary comparison.
 */
const describeFailure = (e) => {
  const code = e?.code ?? e?.signal ?? "";
  if (code === "ETIMEDOUT" || e?.signal === "SIGKILL") {
    return `killed at the ${Math.round(CASE_TIMEOUT_MS / 60000)}-minute case timeout`;
  }
  const said = typeof e?.stderr === "string" ? e.stderr : (e?.stderr?.toString?.() ?? "");
  const line = (said || e?.message || String(e ?? "")).split("\n")[0].trim().slice(0, 160);
  return line || `${code || "the run"} failed and printed nothing`;
};

const rows = [];
/** The first case measured after this run lost the lock, or null. */
let lockLost = null;
for (const id of cases) {
  currentCase = id;
  // The per-case write asks whose lock this is, exactly as the heartbeat does. It did not, and
  // that was the widest hole in the lock: a run that lost the lock - to a force-unlock or to the
  // staleness path - silently reclaimed it at its next case, the new holder's heartbeat then saw
  // a foreign token and stopped beating, and the run that had lost it carried on writing to a
  // lock it no longer held. This fires once per case, which is far more often than the
  // microsecond window the heartbeat has.
  if (!lockIsOurs()) {
    lockCounters.foreignRefusals += 1;
    // The guard stops the write, not the run: exiting would lose the rows, and the rows are what
    // is read. Every row from here is marked instead, so a row measured while another run may
    // have held the lock cannot be mistaken for a clean one.
    if (lockLost === null) lockLost = id;
    console.error(`stopped writing ${LOCK}: it is no longer held by this run (case ${id}); every row from here is marked lockLost`);
  } else {
    writeLock(id);
  }
  // What the case declares, and what this run does about it, read before the checkpoint so
  // the row is looked up under the mode it was measured in rather than under its case id
  // alone.
  const wantsInstall = CASE_META.get(id)?.install === true;
  const installed = wantsInstall && INSTALL_MODE_CASES.has(id);
  const resumed = checkpoint.get(checkpointKey(id, installed ? "install" : "no-install"));
  if (resumed) {
    const replayed = { ...resumed, fromCheckpoint: true, ...(lockLost !== null ? { lockLost: true } : {}) };
    // Replayed rows are published as well as counted. They were not, and OUT_PARTIAL replaces OUT
    // at the end, so a resumed run published only the rows it measured fresh and dropped every
    // replayed one from the durable record - a corpus record that silently loses rows on resume.
    appendFileSync(OUT_PARTIAL, JSON.stringify(replayed) + "\n");
    rows.push(replayed);
    continue;
  }
  // Two trees: a build leaves artefacts behind, and a tree that has already been
  // built is not the tree the other side is asked to score.
  // One input - what the case declares - and one explicit list of the cases scored in
  // that mode. A second per-case field said "no-install" about cases that declared an
  // install and were measured without one, which is the same label as a case that never
  // asked for one; the row carries both facts instead of one ambiguous one. Declared here
  // because the row is built outside the scoring block.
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
      // What the install did, as three numbers: planned, attempted, ran. The middle one is
      // the attempt fact, and it is the one the row could not do without - a refused step and
      // a failed step both leave `installSteps` short, and only `installAttempted` says
      // whether the step was ever invoked.
      installPlanned: countOrNull(r.metrics?.install_planned),
      installAttempted: countOrNull(r.metrics?.install_attempted),
      installSteps: countOrNull(r.metrics?.install_steps),
      // What the suite reported, and what the comparison counts. A refused declaration zeroes
      // the second and leaves the first as evidence.
      executed: countOrNull(r.metrics?.executed_before_refusal ?? r.metrics?.executed_tests),
      credited: countOrNull(r.metrics?.executed_tests),
      creditSource: typeof r.metrics?.credit_source === "string" ? r.metrics.credit_source : null,
      seconds: Math.round((Date.now() - engineStart) / 100) / 10,
    };
  } catch (e) {
    engineRow = { error: describeFailure(e) };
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
    execFileSync(bin, ["conformance", "--case", `corpus/${id}`, "--tree", binTree, "--out", out, ...(installed ? ["--install"] : [])], { stdio: "pipe", timeout: CASE_TIMEOUT_MS, killSignal: "SIGKILL", env: { ...process.env, COVENANT_CACHE_ROOT: binCache } });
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
      installPlanned: countOrNull(got.metrics?.install_planned),
      installAttempted: countOrNull(got.metrics?.install_attempted),
      installSteps: countOrNull(got.metrics?.install_steps),
      executed: countOrNull(got.metrics?.executed_before_refusal ?? got.metrics?.executed_tests),
      credited: countOrNull(got.metrics?.executed_tests),
      creditSource: typeof got.metrics?.credit_source === "string" ? got.metrics.credit_source : null,
      seconds: Math.round((Date.now() - binStart) / 100) / 10,
    };
  } catch (e) {
    binRow = { error: describeFailure(e) };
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
  // Narrow on purpose. The notice alone is not the condition: a notice is a fact about the
  // host, and a row is incomparable only when the two sides were in DIFFERENT install states
  // because of it.
  //
  // This rule fired on all 103 rows for as long as it existed, and the reason is worth
  // keeping: it keys on `noticeNamespace(binRow)`, and the binary used to file
  // install_namespace_required on EVERY scored run - a notice that said "no dependency
  // installation ran" on rows where three of three install steps exited 0. A condition the
  // instrument always reports is not a condition, so `installLanesDisagree` was true of every
  // row it looked at, and python-install-escape was classified NOT COMPARED for its whole
  // life. That read like the rule working. It was the rule being vacuously true, and it hid a
  // real reason divergence underneath for as long as it held. The notice is now filed only
  // where a step was attempted and the host refused it a namespace, which is what makes this
  // condition mean what its name says.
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
  // An error row is never compared. It used to be: the handler read `String(e.stderr ?? e.message)`
  // and a timeout's stderr is an empty Buffer - truthy - so the message came out empty, every
  // truthiness test below said "no error", and a case killed at its timeout was published as a
  // DIFF between the engines. A tree difference that was a clock, which is the class of thing this
  // harness exists to remove.
  const errored = [engineRow, binRow].filter((x) => x && x.error);
  const notComparedReason = errored.length
    ? `${errored.length === 2 ? "both sides" : errored[0] === engineRow ? "the engine" : "the binary"} did not produce a row for this case (${errored[0].error}), so there is nothing to compare`
    : blocked.length
    ? `${blocked.length === 2 ? "both sides" : blocked[0] === engineRow ? "the engine" : "the binary"} could not install on this host (install_namespace_required), so the two sides were not measuring the same thing`
    : installLanesDisagree
      ? "one side's install ran and failed while the other could not attempt it for want of an install namespace (this host cannot sandbox), so the two sides were not measuring the same thing in this mode"
      : null;
  const compared = !notComparedReason;
  // What the install did, read from the counts each side published and stated as one of five
  // states. The row carries the worse of the two sides and names both when they differ: a
  // row that said "passed" while one engine never ran its install would be the same kind of
  // claim the notice made before this change.
  const engineInstall = installStateOf(engineRow, { asked: wantsInstall, mode: installed ? "install" : "no-install" });
  const binaryInstall = installStateOf(binRow, { asked: wantsInstall, mode: installed ? "install" : "no-install" });
  const installState = rowInstallState(engineInstall, binaryInstall);
  const bothReported =
    engineRow && !engineRow.error && binRow && !binRow.error && engineRow.installSteps !== null && binRow.installSteps !== null;
  const installSkew = bothReported
    ? engineInstall === binaryInstall &&
      engineRow.installPlanned === binRow.installPlanned &&
      engineRow.installAttempted === binRow.installAttempted &&
      engineRow.installSteps === binRow.installSteps
      ? null
      : `engine ${engineInstall} ${engineRow.installPlanned ?? "?"}/${engineRow.installAttempted ?? "?"}/${engineRow.installSteps ?? "?"}, binary ${binaryInstall} ${binRow.installPlanned ?? "?"}/${binRow.installAttempted ?? "?"}/${binRow.installSteps ?? "?"}`
    : null;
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
      engineRow.reason === binRow.reason &&
      // And a MATCH says the two sides installed the same number of steps. A row where one
      // engine installed three and the other none agreed on every other field and read as
      // MATCH, which is the same silence this row schema exists to end. Unreported is not a
      // disagreement: a side that did not publish the number is compared as before.
      (engineRow.installSteps === null || binRow.installSteps === null || engineRow.installSteps === binRow.installSteps) &&
      // And a MATCH says the two sides CREDITED the same number of tests. Credited, not
      // executed: two engines that both ran four and credited none agree about the same
      // refusal, and a row where one credits four and the other credits none must not read
      // MATCH because their executed numbers happen to match. Unreported is not a
      // disagreement, the same rule the install count uses.
      (engineRow.credited === null || binRow.credited === null || engineRow.credited === binRow.credited);
  const row = { schema: ROW_SCHEMA, case: id, install: { asked: wantsInstall, state: installState, skew: installSkew }, mode: installed ? "install" : "no-install", cache: "cold-per-side", same, compared, notComparedReason, engine: engineRow, binary: binRow, recordedAt: new Date().toISOString(), head };
  // The guard at the top of the loop only sees cases that START after the lock is lost, so the
  // case in progress - the one most likely to have been measured under another run's lock -
  // published unmarked. This is the only place that knows which case just ran, so the check is
  // repeated here; it costs one read per case.
  if (lockLost === null && !lockIsOurs()) {
    lockLost = id;
    lockCounters.foreignRefusals += 1;
    console.error(`stopped writing ${LOCK}: it is no longer held by this run (case ${id}); every row from here is marked lockLost`);
  }
  // Marked before it is written: the flag was set one line after the append, so the published
  // jsonl carried no lockLost on any row while the console counted it in memory - the summary and
  // the artifact disagreed and the artifact is the one that survives.
  if (lockLost !== null) row.lockLost = true;
  appendFileSync(OUT_PARTIAL, JSON.stringify(row) + "\n");
  rows.push(row);
}

// One more beat between the last case and the reporting section. It bounds the gap up to the
// start of the report, not the report itself: everything below runs after this write.
if (lockIsOurs()) {
  writeLock(currentCase);
  lockCounters.beats += 1;
}

const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
const source = (r) => {
  if (!r.fromCheckpoint) return "fresh";
  const when = r.recordedAt ? r.recordedAt.slice(0, 16).replace("T", " ") : "undated";
  const at = r.head ? (r.head === head ? `${r.head} (same commit)` : `${r.head} (different commit)`) : "unrecorded commit";
  return `REPLAY ${when} @${r.head ?? "?"} ${r.head === head ? "(same commit)" : "(other commit)"}`;
};
// The one line a reader needs before the table, derived from the rows rather than
// asserted here. The notice is filed only where an install step was ATTEMPTED and the host
// would not give it a namespace, so this count is the number of rows whose install lane this
// machine could not isolate - not, as it was before, the number of rows that happened to be
// scored on the machine. The old notice was filed on every scored run, with a sentence that
// said no installation had happened; it said that about rows where three of three steps
// exited 0, and a notice that is true on 99 of 103 rows tells a reader nothing about any of
// them.
const withoutNamespace = rows.filter((r) =>
  [r.engine, r.binary].some((side) => (side?.noticeCodes ?? []).includes("install_namespace_required")),
).length;
// Printed with the other coverage lines at the end of the run rather than alone at the top:
// four unrelated caveats in four places is how a reader learns to skip them, and one heading
// that says what the run could not see reads as a statement about the instrument instead.
const namespaceLine =
  withoutNamespace === 0
    ? `install namespace: on every one of ${rows.length} rows the install either ran inside a namespace or had nothing to install`
    : `install namespace: on ${withoutNamespace} of ${rows.length} rows an install step was attempted and this host would not give it a namespace, so what the install changed cannot be told apart from what the tree shipped`;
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
  // The install state, printed where it is not the uneventful one. A row that planned nothing
  // to install says nothing; every other row says what its install did, because "this tree
  // installed" and "this tree's install never ran" used to read the same on this table.
  const installState = r.install?.state && r.install.state !== "none" ? ` install:${r.install.state}` : "";
  const installSkew = r.install?.skew ? ` SKEW(${r.install.skew})` : "";
  // Printed only where the two disagree: a row where four tests ran and none was credited is
  // the row a reader has to see, and printing 4/4 on every row would bury it.
  const ranVsCredited = (x) =>
    x && x.executed != null && x.credited != null && x.executed !== x.credited ? ` ran ${x.executed}/credited ${x.credited}` : "";
  const evidence = ` ${ranVsCredited(r.engine)}${ranVsCredited(r.binary)}`.trimEnd();
  console.log(`${pad(r.case, 32)} ${pad(status, 7)} ${pad(source(r), 56)} ${fmt(r.engine)} / ${fmt(r.binary)}${family}${installState}${installSkew}${evidence ? ` ${evidence.trim()}` : ""}${clock}`);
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
  console.log("what this run could not see:");
  // The lock's lifecycle, with the counters that say whether it is doing anything at all: a lock
  // that never replaces a stale entry and never refuses a foreign one is indistinguishable from
  // one that is not working, and on CI neither path is ever reached because a stale lock cannot
  // outlive its runner. The release is printed by releaseLock itself, at the moment it happens.
  console.log(
    `  lock: taken ${startedAt}, held ${Math.round((Date.now() - takenAtMs) / 60000)} minutes so far, ${lockCounters.beats} heartbeat(s), ${lockCounters.staleReplaced} stale replaced, ${lockCounters.forceUnlocked} force-unlocked, ${lockCounters.foreignRefusals} foreign refusal(s)`,
  );
  if (lockLost !== null) {
    const marked = rows.filter((r) => r.lockLost).length;
    console.log(
      `  lock: this run lost the lock at case ${lockLost}; ${marked} row(s) from there were measured while another run may have held it, and are marked lockLost`,
    );
  }
  console.log(`  ${namespaceLine}`);
  console.log(
    divergent === 0
      ? "  plans: every row's two plans chose the same family"
      : `  plans: classified ${divergent} of ${rows.length} trees differently (${said}) - the scores agree, the plans do not`,
  );
  // A host that cannot start a sandbox is a threshold, not a constant: the same build scores
  // green at four concurrent sandboxes and files namespace failures at eight. A row carrying
  // the code was not scored, and a green over it says nothing about the tree - so the count is
  // printed beside the other things this run could not see, zero included.
  const sandboxRows = rows.filter((r) =>
    [...(r.engine?.refusals ?? []), ...(r.binary?.refusals ?? [])].some((x) => (x?.code ?? x) === "sandbox_unavailable"),
  ).length;
  console.log(
    sandboxRows === 0
      ? "  sandbox: no row met a host that could not start a sandbox"
      : `  sandbox: ${sandboxRows} of ${rows.length} rows carried sandbox_unavailable on at least one side - those rows were not scored, so a green over them is not a verdict about the tree`,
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
// Where the credited counts came from, on every run. This is the line that makes a broken
// evidence path visible: a family credited from a summary is still suppressible, and a family
// whose events were discarded is worse than one that never emitted, because something was
// attached and its output was thrown away.
{
  const tallyBy = (side) => rows.filter((r) => r[side]?.creditSource).map((r) => r[side].creditSource);
  const of = (side) => {
    const c = tallyBy(side).reduce((m, v) => ({ ...m, [v]: (m[v] ?? 0) + 1 }), {});
    return Object.entries(c).sort().map(([k, v]) => `${v} ${k}`).join(", ") || "unreported";
  };
  console.log(`  credit source: engine ${of("engine")} | binary ${of("binary")}`);
  const discarded = rows.filter((r) => r.engine?.creditSource === "discarded" || r.binary?.creditSource === "discarded");
  if (discarded.length) {
    console.log(
      `  discarded: ${discarded.length} row(s) had their evidence events discarded and their count taken from a summary: ${discarded.map((r) => r.case).join(", ")}`,
    );
  }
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
//
// Not when --only filtered the cases: the published file is the durable record of a whole corpus,
// and a run of two cases must not replace it with two rows. A debugging flag cannot be allowed to
// truncate the record.
if (only && !flag("out", "")) {
  console.log(`--only ${only}: the rows are in ${OUT_PARTIAL} and ${OUT} is left as it was`);
} else if (existsSync(OUT_PARTIAL)) {
  renameSync(OUT_PARTIAL, OUT);
}
// The lock is released by the exit handler and nowhere else: a second call here gave its
// lifetime two owners, and the one that ran after another run had taken the lock removed
// that run's lock rather than this one's.
