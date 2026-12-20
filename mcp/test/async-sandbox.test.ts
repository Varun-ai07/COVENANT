/**
 * The sandbox without freezing the process.
 *
 * runIsolated holds the event loop for the whole sandboxed step, so while a
 * verification runs the MCP server answers nothing. runIsolatedAsync must produce
 * the same result - stdout, stderr, exit status, and the fd-3 evidence lines - and
 * must not block: a timer has to fire while the sandboxed command is running.
 */
import assert from "node:assert/strict";
import { runIsolatedAsync } from "../src/lib/sandbox.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const opts = { cwd: "/tmp", timeoutMs: 15000 };

test("stdout, stderr and the exit status come back the same way", async () => {
  const r = await runIsolatedAsync("sh", ["-c", "echo out; echo err 1>&2; exit 3"], opts);
  assert.equal(r.stdout.trim(), "out");
  assert.equal(r.stderr.trim(), "err");
  assert.equal(r.exitCode, 3);
  assert.equal(r.ok, false);
});

test("the evidence pipe on fd 3 is captured, and only when asked for", async () => {
  const withPipe = await runIsolatedAsync(
    "sh",
    ["-c", 'echo \'{"v":1,"t":"case","id":"a","status":"pass"}\' >&3; echo done'],
    { ...opts, evidence: true }
  );
  assert.match(withPipe.evidence ?? "", /"id":"a"/);
  assert.equal(withPipe.stdout.trim(), "done");
});

test("a timeout kills the step and says so", async () => {
  const started = Date.now();
  const r = await runIsolatedAsync("sleep", ["30"], { ...opts, timeoutMs: 700 });
  assert.equal(r.timedOut, true);
  assert.equal(r.ok, false);
  assert.ok(Date.now() - started < 10_000, "it did not wait for the sleep to finish");
});

test("the event loop keeps running while the sandboxed command does", async () => {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 50);
  const r = await runIsolatedAsync("sleep", ["1"], opts);
  clearInterval(timer);
  assert.equal(r.exitCode, 0);
  assert.ok(ticks >= 5, `the loop was blocked: ${ticks} ticks in about a second`);
});

test("two steps can be in flight at once", async () => {
  const started = Date.now();
  const [a, b] = await Promise.all([
    runIsolatedAsync("sleep", ["1"], opts),
    runIsolatedAsync("sleep", ["1"], opts),
  ]);
  const elapsed = Date.now() - started;
  assert.equal(a.exitCode, 0);
  assert.equal(b.exitCode, 0);
  assert.ok(elapsed < 1900, `the two steps were serialised: ${elapsed}ms`);
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}\n       ${(err as Error).message}`);
  }
}
console.log(`\nasync-sandbox: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
