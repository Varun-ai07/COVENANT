/**
 * The reconciliation pass, pinned where it decides not to act.
 *
 * A task with no verdict on record is not this pass's work: it is a submission
 * waiting for a verifier somebody chose, and writing one here would be the service
 * starting a job nobody asked for rather than finishing one that is stranded by a
 * verdict the escrow will not release. The pass has to see that task and leave it
 * alone, so the check is that it queues nothing and touches nothing.
 */
import assert from "node:assert/strict";
import { AutoVerifier } from "../src/auto-verifier.js";

// Every check is a node:test subtest, so the runner emits one TAP line per check
// with the name it already had - the same shape the rest of this suite uses.
import { test as nodeTest } from "node:test";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

const CLIENT = "0x0000000000000000000000000000000000000001";
const WORKER = "0x0000000000000000000000000000000000000002";

function harness(opts: { nonce: number; status?: number }) {
  const loop = new AutoVerifier({ privateKey: `0x${"11".repeat(32)}` });
  const anyLoop = loop as unknown as Record<string, any>;
  anyLoop.publicClient = {
    getChainId: async () => 84532,
    readContract: async (args: { functionName: string }) => {
      switch (args.functionName) {
        case "taskCount":
          return 1n;
        case "getTask":
          return [CLIENT, WORKER, 1n, 0, opts.status ?? 3, 0, `0x${"00".repeat(32)}`];
        case "hasPassingVerdict":
          return false;
        case "verdictNonce":
          return BigInt(opts.nonce);
        case "getVerdict":
          return { score: 60, threshold: 70 };
        default:
          return 0n;
      }
    },
  };
  anyLoop.chain = { id: 84532 };
  return anyLoop;
}

test("a Submitted task with no verdict on record is left for a verifier somebody chose", async () => {
  const loop = harness({ nonce: 0 });
  const queued = await loop.findStrandedTasks();
  assert.equal(queued, 0);
  assert.equal((loop.jobs as Map<number, unknown>).size, 0);
});

test("a task that is not Submitted is not the pass's work either", async () => {
  const loop = harness({ nonce: 1, status: 2 });
  const queued = await loop.findStrandedTasks();
  assert.equal(queued, 0);
  assert.equal((loop.jobs as Map<number, unknown>).size, 0);
});

test("the completion loop is gone, not merely unused", () => {
  const loop = harness({ nonce: 0 });
  assert.equal(loop.resumePendingCompletions, undefined);
  assert.equal(loop.recordPendingCompletion, undefined);
});
