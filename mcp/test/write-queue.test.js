/**
 * One signer, one write at a time.
 *
 * Two jobs scored at once sent two verdicts with the same nonce. The node took
 * one and rejected the other with "replacement transaction underpriced", the
 * loop logged it and moved on, and a worker's verdict never reached the chain.
 * These tests drive the queue the loop now writes through, with a client that
 * records the nonce it was given, so the failure is reproduced and then shown
 * fixed.
 */
import assert from "node:assert/strict";
import { SignerQueue, sendSerialised, isNonceSymptom } from "../src/lib/write-queue.js";
// Every check is a node:test subtest, so the runner emits one TAP line per check
// with the name it already had. `node --test` is the form the verifier executes;
// a chain of `tsx test/x.test.ts && ...` is a loader, not a runner, so the engine
// refused to run it at all.
import { test as nodeTest } from "node:test";
const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};
/** A wallet that hands out nonces the way a node does: next unused, one at a time. */
function node() {
    let nonce = 0;
    const sent = [];
    return {
        sent,
        async send(tag, delayMs = 0) {
            const mine = nonce++;
            await new Promise((r) => setTimeout(r, delayMs));
            sent.push({ nonce: mine, tag });
            return `0x${mine}`;
        },
    };
}
/**
 * A node that hands out the nonce it has seen used, the way a real one does: the
 * nonce is read when the transaction is built and only counts once it lands.
 */
function racyNode() {
    let used = 0;
    const accepted = [];
    const rejected = [];
    return {
        accepted,
        rejected,
        async send(tag, delayMs) {
            const nonce = used; // read at build time, before anything lands
            await new Promise((r) => setTimeout(r, delayMs));
            if (accepted.includes(nonce)) {
                rejected.push(tag);
                throw new Error("replacement transaction underpriced");
            }
            accepted.push(nonce);
            used = nonce + 1;
            return nonce;
        },
    };
}
test("the bug: two unsynchronised writers take the same nonce and one is rejected", async () => {
    const n = racyNode();
    const outcomes = await Promise.allSettled([n.send("verdict-12", 5), n.send("verdict-13", 10)]);
    assert.deepEqual(n.accepted, [0], "only one verdict landed");
    assert.deepEqual(n.rejected, ["verdict-13"], "the other lost the nonce race");
    assert.equal(outcomes.filter((o) => o.status === "rejected").length, 1);
});
test("the fix: through the queue, two concurrent verdicts land with distinct nonces", async () => {
    const n = racyNode();
    const queue = new SignerQueue();
    const results = await Promise.all([
        sendSerialised(queue, () => n.send("verdict-12", 20)),
        sendSerialised(queue, () => n.send("verdict-13", 0)),
    ]);
    assert.deepEqual(results, [0, 1], "both verdicts landed");
    assert.deepEqual(n.accepted, [0, 1], "distinct nonces, in order");
    assert.deepEqual(n.rejected, [], "nothing lost the race");
});
test("a nonce race that still happens is retried, and the retry lands", async () => {
    const queue = new SignerQueue();
    let calls = 0;
    const result = await sendSerialised(queue, async () => {
        calls++;
        if (calls === 1)
            throw new Error("replacement transaction underpriced");
        return "0xok";
    }, { sleep: async () => { } });
    assert.equal(result, "0xok");
    assert.equal(calls, 2);
});
test("a real failure is not mistaken for a nonce race", async () => {
    const queue = new SignerQueue();
    let calls = 0;
    await assert.rejects(() => sendSerialised(queue, async () => {
        calls++;
        throw new Error("execution reverted: NotSubmitted");
    }, { sleep: async () => { } }));
    assert.equal(calls, 1, "a revert is not retried");
    assert.equal(isNonceSymptom(new Error("nonce too low")), true);
    assert.equal(isNonceSymptom(new Error("execution reverted")), false);
});
test("a rejected write does not poison the queue for the next one", async () => {
    const queue = new SignerQueue();
    await assert.rejects(() => sendSerialised(queue, async () => { throw new Error("boom"); }, { sleep: async () => { } }));
    const ok = await sendSerialised(queue, async () => "0xafter");
    assert.equal(ok, "0xafter");
});
