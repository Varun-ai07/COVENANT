/**
 * The reconciliation pass, against a stubbed chain.
 *
 * The pass is the only part of this service that decides, without an event to
 * prompt it, which tasks to score - so it is the part where a wrong answer costs
 * money rather than time. These checks run with a client that answers from a table,
 * so they need no chain and run in CI.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AutoVerifier } from "../src/auto-verifier.js";
const WORKER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const CLIENT = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const HASH = "0x" + "11".repeat(32);
/** A chain that answers from a table, and can fail one read the way a provider does. */
function stubClient(tasks, failOn) {
    return {
        getChainId: async () => 31337,
        getBlockNumber: async () => 100n,
        getLogs: async () => [],
        readContract: async ({ functionName, args }) => {
            if (failOn && functionName === failOn)
                throw new Error("429 Too Many Requests");
            if (functionName === "taskCount")
                return BigInt(Object.keys(tasks).length);
            // The identity read the verification pipeline makes before it will sign
            // anything, and the one read here whose first argument is an address rather
            // than a task id. Widened so a pass can be followed past the queue.
            if (functionName === "isRegistered")
                return true;
            const id = Number((args ?? [])[0]);
            const task = tasks[id];
            if (!task)
                throw new Error(`no task ${id}`);
            switch (functionName) {
                case "getTask":
                    return [CLIENT, WORKER, 0n, 0, task.status, 0, HASH];
                case "hasPassingVerdict":
                    return task.passing;
                case "verdictNonce":
                    return BigInt(task.nonce);
                case "getVerdict":
                    return { score: task.score, threshold: task.threshold, nonce: BigInt(task.nonce), deliverableHash: HASH, issuedAt: 0n };
                default:
                    throw new Error(`unexpected read ${functionName}`);
            }
        },
    };
}
async function runPass(tasks, failOn) {
    const verifier = new AutoVerifier({
        rpcUrl: "http://127.0.0.1:8545",
        publicClient: stubClient(tasks, failOn),
    });
    const queued = [];
    verifier.queueVerification = async (taskId) => {
        queued.push(Number(taskId));
    };
    verifier.submissionBlockFor = async () => 1n;
    const result = await verifier.findStrandedTasks();
    return { result, queued, verifier };
}
test("a Submitted task whose recorded verdict is below the pass line is re-scored", async () => {
    const { queued, result } = await runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
    assert.deepEqual(queued, [1]);
    assert.equal(result.queued, 1);
});
test("a Submitted task with no verdict is left for a verifier somebody chose", async () => {
    const { queued } = await runPass({ 1: { status: 3, nonce: 0, score: 0, threshold: 0, passing: false } });
    assert.deepEqual(queued, []);
});
test("a task that already passes, or is no longer Submitted, is left alone", async () => {
    const { queued } = await runPass({
        1: { status: 3, nonce: 1, score: 90, threshold: 80, passing: true },
        2: { status: 5, nonce: 1, score: 75, threshold: 70, passing: false },
    });
    assert.deepEqual(queued, []);
});
test("a submission already handled is not scored a second time", async () => {
    const { queued, verifier } = await runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
    assert.deepEqual(queued, [1]);
    verifier.reconciledRecords.set(`1:${HASH}`, { submission: HASH, recorded: 75, status: "handled", at: Date.now() });
    const second = await verifier.findStrandedTasks();
    assert.equal(second.queued, 0);
});
test("a record that failed is retried once its next attempt is due", async () => {
    const { queued, verifier } = await runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
    assert.deepEqual(queued, [1]);
    verifier.reconciledRecords.set(`1:${HASH}`, {
        submission: HASH,
        recorded: 75,
        status: "failed",
        reason: "Cannot resolve a repository",
        attempts: 1,
        at: Date.now() - 60_000,
        nextAt: Date.now() + 600_000,
        blockWindow: 200_000,
    });
    const held = await verifier.findStrandedTasks();
    assert.equal(held.queued, 0, "a failed record inside its backoff is not retried");
    verifier.reconciledRecords.get(`1:${HASH}`).nextAt = Date.now() - 1;
    const retried = await verifier.findStrandedTasks();
    assert.equal(retried.queued, 1, "a failed record whose attempt is due is retried");
});
test("a raised block budget retries a failed record immediately", async () => {
    const previous = process.env.COVENANT_RECONCILE_BLOCK_WINDOW;
    process.env.COVENANT_RECONCILE_BLOCK_WINDOW = "500000";
    try {
        const { queued, verifier } = await runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
        assert.deepEqual(queued, [1]);
        verifier.reconciledRecords.set(`1:${HASH}`, {
            submission: HASH,
            recorded: 75,
            status: "failed",
            reason: "no submission log within 1 blocks of the tip",
            attempts: 1,
            at: Date.now(),
            nextAt: Date.now() + 600_000,
            blockWindow: 1,
        });
        const retried = await verifier.findStrandedTasks();
        assert.equal(retried.queued, 1);
    }
    finally {
        if (previous === undefined)
            delete process.env.COVENANT_RECONCILE_BLOCK_WINDOW;
        else
            process.env.COVENANT_RECONCILE_BLOCK_WINDOW = previous;
    }
});
test("a throttled read aborts the pass rather than reporting it complete", async () => {
    await assert.rejects(() => runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } }, "getTask"), /429/);
});
test("the scan is bounded per pass and covers the window over several passes", async () => {
    const previous = process.env.COVENANT_RECONCILE_SCAN;
    process.env.COVENANT_RECONCILE_SCAN = "2";
    try {
        const tasks = {};
        for (let id = 1; id <= 6; id++)
            tasks[id] = { status: 5, nonce: 1, score: 0, threshold: 0, passing: false };
        const verifier = new AutoVerifier({ rpcUrl: "http://127.0.0.1:8545", publicClient: stubClient(tasks) });
        const seen = [];
        const original = verifier.readEscrow.bind(verifier);
        verifier.readEscrow = async (fn, args) => {
            if (fn === "getTask")
                (seen[seen.length - 1] ??= []).push(Number(args[0]));
            return original(fn, args);
        };
        for (let i = 0; i < 3; i++) {
            seen.push([]);
            await verifier.findStrandedTasks();
        }
        assert.equal(seen[0].length, 2, "one pass reads only the scan budget");
        const covered = new Set(seen.flat());
        assert.equal(covered.size, 6, "three passes cover the whole window");
    }
    finally {
        if (previous === undefined)
            delete process.env.COVENANT_RECONCILE_SCAN;
        else
            process.env.COVENANT_RECONCILE_SCAN = previous;
    }
});
/**
 * The pass followed all the way through: from a stranded record to a verdict the
 * service would sign.
 *
 * The checks above stop at the queue, which says the pass picked the task up. That
 * is not the same as the task being re-scored, and the difference is the whole
 * point of the pass: a money path whose only positive proof is a chain somebody
 * stands up by hand regresses quietly. So the pipeline is stubbed from the
 * attestation through to the verdict submission, and the assertion is on the
 * verdict the service would have written, not on the queue entry.
 */
async function runPipeline(tasks) {
    const verifier = new AutoVerifier({
        rpcUrl: "http://127.0.0.1:8545",
        publicClient: stubClient(tasks),
    });
    verifier.submissionBlockFor = async () => 1n;
    // The pipeline's two ends: what the verifier would score, and the verdict it
    // would sign. Everything between them is the real code.
    verifier.resolveAttestation = async () => ({
        struct: { commit: `0x${"22".repeat(32)}`, repoHash: HASH, path: "", version: 1, nonce: 1n },
        repoUrl: "https://github.com/example/ledger",
        path: "",
    });
    const scored = [];
    verifier.verifyRepo = async () => {
        scored.push(1);
        return { score: 62, verdict: "partial", band: "inconclusive", gates: [], signals: [], checks: [], summary: "stub", recommendations: [], evidenceHash: HASH };
    };
    const verdicts = [];
    verifier.submitVerdictForJob = async (job, result) => {
        verdicts.push({ taskId: Number(job.taskId), score: result.score });
        return true;
    };
    verifier.walletClient = { account: { address: CLIENT } };
    await verifier.findStrandedTasks();
    // The pass queues and returns; the job runs behind it. Wait for it to settle.
    for (let i = 0; i < 50 && verifier.jobs.size > 0 && [...verifier.jobs.values()].some((j) => j.status === "running" || j.status === "pending"); i++) {
        await new Promise((r) => setTimeout(r, 20));
    }
    return { scored, verdicts, verifier };
}
test("a stranded task with a below-pass verdict is re-scored and a verdict is submitted", async () => {
    const { scored, verdicts } = await runPipeline({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
    assert.equal(scored.length, 1, "the deliverable is scored again");
    assert.deepEqual(verdicts, [{ taskId: 1, score: 62 }], "the new score is what the service would sign");
});
test("a deliverable that scores below the pass line twice is not queued a third time", async () => {
    const tasks = { 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } };
    const { scored, verdicts, verifier } = await runPipeline(tasks);
    assert.equal(scored.length, 1, "the submission is scored once by the pass");
    assert.deepEqual(verdicts, [{ taskId: 1, score: 62 }], "and the service signs that score");
    // The verdict landed: the escrow now holds nonce 2, still below the pass line, and
    // the submission is unchanged. The pass has already spent its one attempt on it.
    tasks[1].nonce = 2;
    tasks[1].score = 62;
    const again = await verifier.findStrandedTasks();
    assert.equal(again.queued, 0, "a submission is reconciled once, not once per verdict");
    assert.equal(scored.length, 1, "the deliverable is not cloned or run again");
});
test("a task the escrow already passes, has no verdict for, or is not Submitted is never scored", async () => {
    const { scored, verdicts } = await runPipeline({
        1: { status: 3, nonce: 1, score: 90, threshold: 80, passing: true },
        2: { status: 3, nonce: 0, score: 0, threshold: 0, passing: false },
        3: { status: 5, nonce: 1, score: 75, threshold: 70, passing: false },
    });
    assert.equal(scored.length, 0, "nothing is cloned or run");
    assert.deepEqual(verdicts, [], "and nothing is signed");
});
