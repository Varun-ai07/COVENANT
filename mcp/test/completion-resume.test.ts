/**
 * A signed verdict whose completion never landed.
 *
 * The live loop signed task 10's verdict, then failed the completion on an RPC
 * error and reported the task as handled. Here the completion is driven with a
 * client that refuses twice the way a dead endpoint refuses and then answers, so
 * the record is written, the retries happen, and the resume finishes the job and
 * clears it. No chain writes: the clients are injected.
 */
import assert from "node:assert/strict";
import { AutoVerifier } from "../src/auto-verifier.js";
import { loadStore, saveStore } from "../src/lib/store.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const STORE = "pending_completions";
const TASK = 991234n;
const dead = () => new Error("RPC Request failed. Details: connect ECONNREFUSED 127.0.0.1:8545");

function harness(failures: number) {
  const loop = new AutoVerifier({ privateKey: `0x${"11".repeat(32)}` });
  const writes: string[] = [];
  let calls = 0;
  const anyLoop = loop as unknown as Record<string, unknown>;
  anyLoop.publicClient = {
    getChainId: async () => 84532,
    readContract: async () => [
      "0x0000000000000000000000000000000000000001", // client
      "0x0000000000000000000000000000000000000002", // worker
      1n, 0, 3, 0, `0x${"00".repeat(32)}`, // status 3 = Submitted
    ],
  };
  anyLoop.walletClient = {
    account: { address: "0x0000000000000000000000000000000000000001" },
    signMessage: async () => `0x${"22".repeat(65)}`,
    writeContract: async (args: { functionName: string }) => {
      calls++;
      if (calls <= failures) throw dead();
      writes.push(args.functionName);
      return `0x${"ab".repeat(32)}`;
    },
  };
  anyLoop.chain = { id: 84532 };
  return { loop, writes, calls: () => calls };
}

test("a recorded completion is finished on the next start, after retries", async () => {
  saveStore(STORE, {
    [String(TASK)]: { taskId: Number(TASK), worker: "0x0000000000000000000000000000000000000002", score: 97, verdictTx: `0x${"cd".repeat(32)}`, reason: "RPC Request failed", kind: "transport", at: 1 },
  });
  const h = harness(2);
  await (h.loop as unknown as { resumePendingCompletions: () => Promise<void> }).resumePendingCompletions();
  assert.equal(h.calls(), 3, "two transport failures then the write lands");
  assert.deepEqual(h.writes, ["completeTask"]);
  const left = loadStore<Record<string, unknown>>(STORE, {});
  assert.equal(left[String(TASK)], undefined, "the record is cleared once the task is complete");
  saveStore(STORE, {});
});

test("a completion that still cannot be written stays recorded", async () => {
  saveStore(STORE, {
    [String(TASK)]: { taskId: Number(TASK), worker: "0x0000000000000000000000000000000000000002", score: 97, reason: "RPC Request failed", kind: "transport", at: 1 },
  });
  const h = harness(99);
  await (h.loop as unknown as { resumePendingCompletions: () => Promise<void> }).resumePendingCompletions();
  assert.ok(h.calls() >= 4, "it retried");
  const left = loadStore<Record<string, unknown>>(STORE, {});
  assert.ok(left[String(TASK)], "still recorded for the next start");
  saveStore(STORE, {});
});

test("a task that is no longer Submitted is dropped, not paid twice", async () => {
  saveStore(STORE, {
    [String(TASK)]: { taskId: Number(TASK), worker: "0x0000000000000000000000000000000000000002", score: 97, reason: "RPC Request failed", kind: "transport", at: 1 },
  });
  const h = harness(0);
  (h.loop as unknown as Record<string, unknown>).publicClient = {
    getChainId: async () => 84532,
    readContract: async () => ["0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002", 1n, 0, 5, 0, `0x${"00".repeat(32)}`],
  };
  await (h.loop as unknown as { resumePendingCompletions: () => Promise<void> }).resumePendingCompletions();
  assert.equal(h.calls(), 0, "no write for a completed task");
  const left = loadStore<Record<string, unknown>>(STORE, {});
  assert.equal(left[String(TASK)], undefined);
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
console.log(`\ncompletion-resume: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
