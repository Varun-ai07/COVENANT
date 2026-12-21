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
/** The tip the stub chain reports. Age is counted from here. */
const TIP = 100;
/**
 * The grace period these checks run under, in blocks.
 *
 * Set explicitly rather than left to the default, which is twice the poll's
 * lookback: a test that names the line it is testing against reads better than one
 * that depends on 12000.
 */
const GRACE_BLOCKS = "50";
function withGrace(body) {
    const previous = process.env.COVENANT_RECONCILE_GRACE_BLOCKS;
    process.env.COVENANT_RECONCILE_GRACE_BLOCKS = GRACE_BLOCKS;
    return body().finally(() => {
        if (previous === undefined)
            delete process.env.COVENANT_RECONCILE_GRACE_BLOCKS;
        else
            process.env.COVENANT_RECONCILE_GRACE_BLOCKS = previous;
    });
}
/** The submission block the pass reads for a task, from the table. */
function submissionBlockFor(tasks) {
    return async (taskId) => BigInt(tasks[Number(taskId)]?.submittedAtBlock ?? TIP);
}
/** A chain that answers from a table, and can fail one read the way a provider does. */
function stubClient(tasks, failOn) {
    return {
        getChainId: async () => 31337,
        getBlockNumber: async () => BigInt(TIP),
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
    verifier.submissionBlockFor = submissionBlockFor(tasks);
    const result = await verifier.findStrandedTasks();
    return { result, queued, verifier };
}
test("a Submitted task whose recorded verdict is below the pass line is re-scored", async () => {
    const { queued, result } = await runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
    assert.deepEqual(queued, [1]);
    assert.equal(result.queued, 1);
});
test("a verdictless task younger than the grace period is left to the event poll", () => withGrace(async () => {
    // Ten blocks old, against a fifty block grace: still inside the window the
    // poll reads, so the poll is the one that should score it.
    const { queued } = await runPass({
        1: { status: 3, nonce: 0, score: 0, threshold: 0, passing: false, submittedAtBlock: TIP - 10 },
    });
    assert.deepEqual(queued, [], "a fresh submission is not this pass's work");
}));
test("a verdictless task older than the grace period is queued and re-scored", () => withGrace(async () => {
    // The common stranded case: Submitted, no verdict at all, and past the poll's
    // window. Nothing else in the escrow can move it, so the pass must.
    const { scored, verdicts } = await runPipeline({
        1: { status: 3, nonce: 0, score: 0, threshold: 0, passing: false, submittedAtBlock: 1 },
    });
    assert.equal(scored.length, 1, "the deliverable is scored");
    assert.deepEqual(verdicts, [{ taskId: 1, score: 62 }], "and a verdict is what the service would sign");
}));
test("a below-line verdict is re-scored whatever the age of the submission", () => withGrace(async () => {
    // The grace period exists for the verdictless path only. A recorded verdict is
    // proof the poll already ran, so gating this one would break what works.
    const { queued } = await runPass({
        1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false, submittedAtBlock: TIP - 1 },
    });
    assert.deepEqual(queued, [1], "a fresh submission with a recorded verdict is still stranded work");
}));
test("a task that already passes, or is no longer Submitted, is left alone", async () => {
    // Both old enough that the grace period is not the reason they are skipped.
    const { queued } = await runPass({
        1: { status: 3, nonce: 1, score: 90, threshold: 80, passing: true, submittedAtBlock: 1 },
        2: { status: 5, nonce: 1, score: 75, threshold: 70, passing: false, submittedAtBlock: 1 },
    });
    assert.deepEqual(queued, []);
});
test("a verdict record already handled is not scored a second time", async () => {
    const { queued, verifier } = await runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
    assert.deepEqual(queued, [1]);
    verifier.reconciledRecords.set("1:1", { nonce: 1, recorded: 75, status: "handled", at: Date.now() });
    const second = await verifier.findStrandedTasks();
    assert.equal(second.queued, 0);
});
test("a record that failed is retried once its next attempt is due", async () => {
    const { queued, verifier } = await runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
    assert.deepEqual(queued, [1]);
    verifier.reconciledRecords.set("1:1", {
        nonce: 1,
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
    verifier.reconciledRecords.get("1:1").nextAt = Date.now() - 1;
    const retried = await verifier.findStrandedTasks();
    assert.equal(retried.queued, 1, "a failed record whose attempt is due is retried");
});
test("a raised block budget retries a failed record immediately", async () => {
    const previous = process.env.COVENANT_RECONCILE_BLOCK_WINDOW;
    process.env.COVENANT_RECONCILE_BLOCK_WINDOW = "500000";
    try {
        const { queued, verifier } = await runPass({ 1: { status: 3, nonce: 1, score: 75, threshold: 70, passing: false } });
        assert.deepEqual(queued, [1]);
        verifier.reconciledRecords.set("1:1", {
            nonce: 1,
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
    verifier.submissionBlockFor = submissionBlockFor(tasks);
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
test("a task the escrow already passes, has no verdict for yet, or is not Submitted is never scored", async () => {
    const { scored, verdicts } = await runPipeline({
        1: { status: 3, nonce: 1, score: 90, threshold: 80, passing: true },
        // 2 is verdictless but young: the event poll's to pick up, not the pass's.
        2: { status: 3, nonce: 0, score: 0, threshold: 0, passing: false, submittedAtBlock: TIP - 1 },
        3: { status: 5, nonce: 1, score: 75, threshold: 70, passing: false },
    });
    assert.equal(scored.length, 0, "nothing is cloned or run");
    assert.deepEqual(verdicts, [], "and nothing is signed");
});
