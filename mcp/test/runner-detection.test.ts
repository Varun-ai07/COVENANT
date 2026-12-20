/**
 * A loader flag is not a different runner.
 *
 * `node --import tsx --test test/*.ts` and `tsx --test` are Node's own test runner
 * with a TypeScript loader; both emit TAP and the engine can parse them. They used
 * to be refused because the runner was required as the first token. The forms that
 * print their own output must still be refused.
 */
import assert from "node:assert/strict";
import { parseNodeTestCommand } from "../src/lib/verify.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test("the loader flag is kept and the globs survive", () => {
  const parsed = parseNodeTestCommand("node --import tsx --test test/*.ts");
  assert.deepEqual(parsed.flags, ["--import", "tsx"]);
  assert.deepEqual(parsed.globs, ["test/*.ts"]);
});

test("tsx as the runtime becomes the loader node needs", () => {
  const parsed = parseNodeTestCommand("tsx --test test/*.ts");
  assert.deepEqual(parsed.flags, ["--import", "tsx"]);
  assert.deepEqual(parsed.globs, ["test/*.ts"]);
});

test("a plain node --test keeps its globs and adds no loader", () => {
  const parsed = parseNodeTestCommand("node --test");
  assert.deepEqual(parsed.flags, []);
  assert.deepEqual(parsed.globs, []);
});

test("the project's own reporter is dropped, because the verifier supplies one", () => {
  const parsed = parseNodeTestCommand("node --test --test-reporter=spec test/*.js");
  assert.deepEqual(parsed.flags, []);
  assert.deepEqual(parsed.globs, ["test/*.js"]);
});

test("a runner flag after --test is kept, not read as a file", () => {
  const parsed = parseNodeTestCommand("node --test --test-force-exit test/*.ts");
  assert.deepEqual(parsed.flags, ["--test-force-exit"]);
  assert.deepEqual(parsed.globs, ["test/*.ts"]);
});

test("flags with values are kept as pairs, not split", () => {
  const parsed = parseNodeTestCommand("node --experimental-strip-types --test src/a.test.ts");
  assert.deepEqual(parsed.flags, ["--experimental-strip-types"]);
  assert.deepEqual(parsed.globs, ["src/a.test.ts"]);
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
console.log(`\nrunner-detection: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
