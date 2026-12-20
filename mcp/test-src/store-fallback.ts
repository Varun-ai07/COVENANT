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

// Every check is a node:test subtest, so the runner emits one TAP line per check
// with the name it already had. `node --test` is the form the verifier executes;
// a chain of `tsx test/x.test.ts && ...` is a loader, not a runner, so the engine
// refused to run it at all.
import { test as nodeTest } from "node:test";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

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
