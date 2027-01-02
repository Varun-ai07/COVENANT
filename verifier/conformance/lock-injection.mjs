// A corpus run that loses its lock must mark every row from there.
//
// The corpus cannot see this path: a fresh CI runner never has a second run take the lock, so
// every published run reads "0 foreign refusal(s)" and the guard that stops a lost lock from
// being reclaimed is exercised by nothing. This is that exercise, and it is deliberately
// small - one child, one case pair, one injected token - because the failure it guards is
// silent: rows measured while another run held the lock look exactly like clean rows.
//
// It fails on a harness that does not mark rows, which is the point.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const WORK = join(homedir(), ".covenant-conformance", "corpus");
const LOCK = join(WORK, ".lock");
const OUT = join(WORK, "corpus-compare.jsonl");

// Two cases: the first takes a few seconds, so the second case's write happens after the
// injection and is the row that must be marked.
const CASES = "assert-nothing-at-volume,empty-directory";

rmSync(OUT, { force: true });
rmSync(LOCK, { force: true });

const child = spawn(process.execPath, [join(here, "corpus-compare.mjs"), "--only", CASES], {
  stdio: ["ignore", "pipe", "pipe"],
});
let said = "";
child.stdout.on("data", (c) => (said += c.toString()));
child.stderr.on("data", (c) => (said += c.toString()));

const inject = setTimeout(() => {
  writeFileSync(
    LOCK,
    JSON.stringify({ pid: 1, token: "injected-foreign-token", startedAt: new Date().toISOString(), head: "injected", case: "injected" }, null, 2),
  );
}, 2000);

const fail = (why) => {
  console.error(`FAIL: ${why}`);
  console.error(said.split("\n").slice(-12).join("\n"));
  try {
    rmSync(LOCK, { force: true });
  } catch {}
  process.exit(1);
};

child.on("close", (code) => {
  clearTimeout(inject);
  if (code !== 0) fail(`the run exited ${code}; a lost lock must not stop the run, because the rows are what is read`);
  let rows = [];
  try {
    rows = readFileSync(OUT, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) {
    fail(`no published rows: ${e.message}`);
  }
  const marked = rows.filter((r) => r.lockLost === true);
  if (marked.length === 0) {
    fail(`the run lost its lock and ${rows.length} published row(s) carry no lockLost - a row measured while another run held the lock is indistinguishable from a clean one`);
  }
  if (!/lock: this run lost the lock at case \S+; \d+ row\(s\)/.test(said)) {
    fail("the summary did not say which case the lock was lost at");
  }
  try {
    rmSync(LOCK, { force: true });
  } catch {}
  console.log(`ok: ${marked.length} of ${rows.length} row(s) marked lockLost after a foreign token replaced the lock`);
  console.log(`ok: the run finished with ${rows.length} row(s) published rather than exiting on the refusal`);
});
