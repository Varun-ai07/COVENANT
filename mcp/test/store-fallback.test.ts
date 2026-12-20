/**
 * The store must remember what it is told, with or without the native binding.
 *
 * A tree without a compiled better-sqlite3 used to import the sqlite module
 * successfully and then fail on every write while returning empty on every read,
 * so a recorded deliverable vanished and the verifier reported "this submission
 * was made on another server" for a submission made on this one.
 */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { loadStore, saveStore } from "../src/lib/store.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test("a value written to the store is read back", () => {
  const name = `store-fallback-probe-${Date.now()}`;
  saveStore(name, { hello: "world", n: 7 });
  const back = loadStore<{ hello: string; n: number }>(name, { hello: "", n: 0 });
  assert.equal(back.hello, "world");
  assert.equal(back.n, 7);
  try {
    rmSync(join(homedir(), ".covenant-data", `${name}.json`), { force: true });
  } catch {}
});

test("an absent store returns the default rather than throwing", () => {
  const back = loadStore<Record<string, string>>(`never-written-${Date.now()}`, {});
  assert.deepEqual(back, {});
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
console.log(`\nstore-fallback: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
