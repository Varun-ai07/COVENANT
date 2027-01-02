// A corpus run that loses its lock must mark every row measured after the loss - including the
// case that was in progress when it happened.
//
// The corpus cannot see this path: a fresh CI runner never has a second run take the lock, so
// every published run reads "0 foreign refusal(s)" and the guard that stops a lost lock from
// being reclaimed is exercised by nothing. This is that exercise, and it is deliberately small -
// one child, three cases, one injected token - because the failure it guards is silent: a row
// measured while another run held the lock looks exactly like a clean one.
//
// The assertion is two-sided on purpose. "Something is marked" passes on a regression that marks
// every row, so the first row - written before the lock was taken - must be unmarked, and a row
// after it must be marked.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const WORK = join(homedir(), ".covenant-conformance", "corpus");
const LOCK = join(WORK, ".lock");
const OUT = join(WORK, "lock-injection.jsonl");
const PARTIAL = `${OUT}.partial`;

// Three cases: the first is slow enough that its row lands before the injection, so the run has
// a clean row to protect and at least one later row to mark.
const CASES = "assert-nothing-at-volume,empty-directory,single-file";

// The publication refusals, asserted rather than read. A guard exercised only by hand is a guard
// with no test, and the symlink case is the one that truncated the durable record when it was run
// by hand - so it is the one that must be here.
const harnessRefuses = (args, expected) => {
  const run = spawnSync(process.execPath, [join(here, "corpus-compare.mjs"), ...args], {
    encoding: "utf-8",
    timeout: 120_000,
  });
  const said = `${run.stdout ?? ""}${run.stderr ?? ""}`;
  if (run.error) return `${args.join(" ")} did not refuse, it ${run.error.code === "ETIMEDOUT" ? "hung until the test killed it" : `failed to run: ${run.error.message}`}`;
  if (run.status === 0) return `accepted ${args.join(" ")}; it should have refused`;
  if (!said.includes(expected)) return `refused ${args.join(" ")} for the wrong reason: ${said.split("\n").find((l) => l.includes("Error")) ?? said.slice(0, 200)}`;
  return null;
};

// A host that cannot make a symlink would otherwise fail this case with ENOENT - the right
// outcome for the wrong reason. The home directory is tried first because it is where the
// record lives; the temp directory is the fallback, since the case only needs a parent that
// resolves to WORK. A skip that cannot say why is nearly as bad as a pass, so the reason is
// printed with it: this case exists because a symlinked --out truncated the durable record
// when it was run by hand, and it reading as covered while not running is worse than it not
// existing.
const linkIn = (parent) => {
  const link = join(parent, "corpus-symlink");
  rmSync(link, { force: true });
  symlinkSync(WORK, link, "dir");
  return link;
};
let linkDir = "";
let skipReason = "";
for (const parent of [join(WORK, ".."), tmpdir()]) {
  try {
    linkDir = linkIn(parent);
    break;
  } catch (e) {
    skipReason += `${skipReason ? "; " : ""}${parent}: ${e.code ?? e.message}`;
  }
}
if (!linkDir) console.log(`skip: the symlinked-parent case was skipped - no symlink could be made (${skipReason})`);
const refusals = [
  [["--out", join(WORK, "corpus-compare.jsonl")], "is a file this harness owns"],
  [["--out", join(WORK, "corpus-compare.jsonl.partial")], "is a file this harness owns"],
  [["--out", join(WORK, ".lock")], "is a file this harness owns"],
  ...(linkDir ? [[["--out", join(linkDir, "corpus-compare.jsonl")], "is a file this harness owns"]] : []),
  [["--out", join(WORK, "no-such-directory", "rows.jsonl")], "ENOENT"],
];
for (const [args, expected] of refusals) {
  const wrong = harnessRefuses(args, expected);
  if (wrong) {
    console.error(`FAIL: ${wrong}`);
    try {
      rmSync(LOCK, { force: true });
    } catch {}
    process.exit(1);
  }
}
console.log(`ok: ${refusals.length} publication targets refused - the durable record, its partial file, the lock,${linkDir ? " a symlink to the record," : ""} and a directory that does not exist`);

rmSync(LOCK, { force: true });
// A stale file from a previous run would be read as this run's published rows.
rmSync(OUT, { force: true });
rmSync(PARTIAL, { force: true });

// --out gives the run a published file of its own. The run is filtered, and a filtered run is
// refused the durable record by design - so without --out this test could only read the partial
// file, which would assert that a row object had the flag before it was written rather than that
// the published file carries it. The rename is the thing being checked, so it has to run.
const child = spawn(process.execPath, [join(here, "corpus-compare.mjs"), "--only", CASES, "--out", OUT], {
  stdio: ["ignore", "pipe", "pipe"],
});
let said = "";
child.stdout.on("data", (c) => (said += c.toString()));
child.stderr.on("data", (c) => (said += c.toString()));

const parseRows = (path) => {
  try {
    return readFileSync(path, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
// The injection waits on the partial (the only file that exists while the run is going); every
// assertion below reads the published file, which is what a reader of a corpus run sees.
const partialRows = () => parseRows(PARTIAL);

// Wait for the first row rather than guessing a delay: the injection has to land after it, or the
// run has no clean row to compare against and the two-sided assertion cannot be made.
let injected = false;
const poll = setInterval(() => {
  if (injected) return;
  if (partialRows().length === 0) return;
  injected = true;
  clearInterval(poll);
  writeFileSync(
    LOCK,
    JSON.stringify({ pid: 1, token: "injected-foreign-token", startedAt: new Date().toISOString(), head: "injected", case: "injected" }, null, 2),
  );
}, 250);

const fail = (why) => {
  clearInterval(poll);
  console.error(`FAIL: ${why}`);
  console.error(said.split("\n").slice(-12).join("\n"));
  try {
    rmSync(LOCK, { force: true });
  } catch {}
  process.exit(1);
};

child.on("close", (code) => {
  clearInterval(poll);
  if (!injected) fail("the first row never landed, so the injection never happened");
  if (code !== 0) fail(`the run exited ${code}; a lost lock must not stop the run, because the rows are what is read`);
  const rows = parseRows(OUT);
  if (rows.length < 2) fail(`only ${rows.length} row(s) were published; the run should have measured all three cases`);
  if (rows[0].lockLost === true) {
    fail("the first row is marked lockLost, but it was written before the lock was taken - the marking is not tracking the loss");
  }
  const marked = rows.filter((r) => r.lockLost === true);
  if (marked.length === 0) {
    fail(`the run lost its lock after ${rows.length} row(s) and none of the later ones carry lockLost - a row measured while another run held the lock is indistinguishable from a clean one`);
  }
  if (!/lock: this run lost the lock at case \S+; \d+ row\(s\)/.test(said)) {
    fail("the summary did not say which case the lock was lost at");
  }
  try {
    rmSync(LOCK, { force: true });
  } catch {}
  console.log(`ok: ${rows[0].case} was written before the loss and is unmarked`);
  console.log(`ok: ${marked.length} of the ${rows.length - 1} row(s) written after the loss are marked lockLost (${marked.map((r) => r.case).join(", ")})`);
  console.log(`ok: the run finished with ${rows.length} row(s) published rather than exiting on the refusal`);
});
