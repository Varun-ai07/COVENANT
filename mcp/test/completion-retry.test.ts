/**
 * The completion write, when the RPC is not there.
 *
 * The failure this covers is the one the live loop hit: the verdict was signed
 * and recorded, the completion transaction failed on a transport error, and the
 * task was left Submitted with the money in escrow while the run reported
 * success. These tests drive the same helper the loop uses, with a client that
 * fails the way a dead endpoint fails and then comes back.
 */
import assert from "node:assert/strict";
import { classifyWriteError, writeWithRetry } from "../src/lib/retry-write.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const dead = () => new Error("RPC Request failed.\n\nURL: https://sepolia.base.org\n\nDetails: connect ECONNREFUSED 127.0.0.1:8545");
const revert = () => Object.assign(new Error("The contract function \"completeTask\" reverted."), { details: "execution reverted" });

test("a dead endpoint is a transport failure, not a revert", () => {
  assert.equal(classifyWriteError(dead()), "transport");
});

test("a revert is a revert even when the message mentions a failed request", () => {
  assert.equal(classifyWriteError(new Error("Request failed: execution reverted")), "revert");
});

test("a transport failure is retried and the write lands on the third attempt", async () => {
  const delays: number[] = [];
  let calls = 0;
  const result = await writeWithRetry(
    async () => {
      calls++;
      if (calls < 3) throw dead();
      return "0xabc";
    },
    { sleep: async (ms) => { delays.push(ms); } }
  );
  assert.equal(result.ok, true);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [300, 600], "backoff doubles between attempts");
});

test("a revert stops at once: no retry, no backoff", async () => {
  let calls = 0;
  const delays: number[] = [];
  const result = await writeWithRetry(
    async () => {
      calls++;
      throw revert();
    },
    { sleep: async (ms) => { delays.push(ms); } }
  );
  assert.equal(result.ok, false);
  assert.equal(result.kind, "revert");
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
});

test("a dead endpoint that never comes back gives up with the task still unhandled", async () => {
  let calls = 0;
  const result = await writeWithRetry(
    async () => {
      calls++;
      throw dead();
    },
    { attempts: 4, sleep: async () => {} }
  );
  assert.equal(result.ok, false);
  assert.equal(result.kind, "transport");
  assert.equal(calls, 4, "bounded, not infinite");
  assert.equal(result.attempts, 4);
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
console.log(`\ncompletion-retry: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
