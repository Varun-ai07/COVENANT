/**
 * corven_batch may not report an effect the chain did not give it.
 *
 * Three findings from the tool-layer review, all the same rule that corven_wallet
 * already follows (read the state back, return an error when it disagrees):
 *
 *  T4  the batch was stored under the receipt block number because a write
 *      returns no batchId, so progress and cancel answered "Batch not found"
 *      for the id the chain had just assigned.
 *  T3  verify wrote completed + score 100 into the store before sending, and
 *      kept that record when aggregateResults reverted NotAllSubmitted.
 *  T2  cancel wrote a local flag and returned the title "Batch #N Cancelled"
 *      while sending no transaction, so the escrow tasks stayed funded.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";
import { resolveCreatedBatchId, batchRecordAfterAggregate } from "../src/tools/corven-batch.js";

const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "src", "tools", "corven-batch.ts"), "utf8");

const record = () => ({
    tasks: [
        { taskId: 0, status: "pending", score: null },
        { taskId: 1, status: "pending", score: null },
    ],
    createdAt: 1,
    completedAt: null,
    reclaimed: [],
});

test("T4: the batch id is the counter the chain advanced to, not a block number", () => {
    // batchCounter 7 -> 8 means the chain assigned batch 8.
    assert.equal(resolveCreatedBatchId(7n, 8n), 8);
});

test("T4: a write that did not advance the counter yields no id rather than a guess", () => {
    assert.equal(resolveCreatedBatchId(7n, 7n), null);
    assert.equal(resolveCreatedBatchId(7n, 6n), null);
});

test("T3: a batch that did not aggregate keeps its record untouched", () => {
    const before = record();
    assert.equal(batchRecordAfterAggregate(before, "InProgress", 42), null);
    assert.equal(batchRecordAfterAggregate(before, "Unknown", 42), null);
    assert.deepEqual(before.tasks.map((t) => t.status), ["pending", "pending"]);
});

test("T3: an aggregated batch records completion and no invented score", () => {
    const after = batchRecordAfterAggregate(record(), "Completed", 42);
    assert.ok(after, "an aggregated batch must update the record");
    assert.equal(after.completedAt, 42);
    assert.deepEqual(after.tasks.map((t) => t.status), ["completed", "completed"]);
    assert.deepEqual(after.tasks.map((t) => t.score), [null, null]);
    assert.equal(after.reclaimed.length, 0);
});

test("T3: no batch record is written before the transaction is sent", () => {
    // The store write in verify must sit after the chain read that confirms the
    // aggregate, otherwise a reverted aggregateResults leaves a fake record.
    const verify = source.slice(source.indexOf('if (action === "verify")'), source.indexOf('if (action === "get")'));
    const firstStoreWrite = verify.indexOf('saveStore("batch_status"');
    const chainRead = verify.indexOf('"getBatch"');
    assert.ok(chainRead > -1, "verify must read the batch back from the chain");
    assert.ok(firstStoreWrite > chainRead, "the store write must come after the chain read");
    assert.ok(!/score = 100|score: 100/.test(verify), "verify must not invent a score");
});

test("T2: cancel reclaims on chain and never claims a local cancellation", () => {
    const cancel = source.slice(source.indexOf('if (action === "cancel")'), source.indexOf('if (action === "withdraw")'));
    assert.ok(cancel.includes('"reclaimExpiredTask"'), "cancel must send the only on-chain exit, reclaimExpiredTask");
    assert.ok(cancel.includes('"taskReclaimed"'), "cancel must read the reclaim back from the chain");
    assert.ok(cancel.includes('"claimable"'), "cancel must report what the refund credited");
    assert.ok(!/Cancelled`/.test(cancel), "cancel must not return a title saying the batch was cancelled");
    assert.ok(!cancel.includes("cancelled = true"), "cancel must not write a local cancellation flag");
});

test("T2: withdraw takes the refund cancel credited, and checks it cleared", () => {
    const withdraw = source.slice(source.indexOf('if (action === "withdraw")'));
    assert.ok(withdraw.includes('"withdraw"'), "withdraw must call ParallelTaskBatch.withdraw");
    assert.ok(withdraw.includes('after !== 0n'), "withdraw must verify the claimable balance cleared");
});
