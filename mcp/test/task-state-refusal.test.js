/**
 * What a refused claim says about the task it found.
 *
 * CovenantEscrow raises NotSubmitted for every status except Submitted, and the
 * tool answered all of them with "The task has no submission yet. Have the worker
 * submit first". A live run on Base Sepolia found the case that breaks it: task 10
 * had completed and paid out, the worker's claim reverted NotSubmitted, and the
 * tool told it to submit work that already existed.
 *
 * These checks fail on the old mapping: the first one because the old message
 * never named a state, the second because the old text is exactly the sentence it
 * asserts is gone.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { notSubmittedRefusal, unknownStateRefusal } from "../src/lib/taskState.js";
import { parseContractError } from "../src/lib/formatResponse.js";
const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};
// The old branch, verbatim. Kept here so the checks below can show what they
// would have got instead of only asserting the new text.
const OLD_NOT_SUBMITTED = {
    error: "The task has no submission yet.",
    cause: "A verdict can only be recorded for a Submitted task, and the worker can only claim one that is Submitted.",
    fix: "Have the worker submit first with corven_task({ action: 'submit' }).",
};
test("a claim on a Completed task names Completed and does not send the worker back to submit", () => {
    const refusal = notSubmittedRefusal(5, { taskId: 10, action: "claim" });
    assert.ok(refusal, "a Completed task must be refused");
    assert.match(refusal.error, /Task #10 is Completed/);
    assert.match(refusal.cause, /completed/);
    // The instruction that sent the live run after work it had already delivered.
    assert.doesNotMatch(refusal.fix, /action: 'submit'/);
    assert.doesNotMatch(refusal.error, /no submission yet/i);
    // And it says what that state allows instead.
    assert.match(refusal.fix, /corven_task\(\{ action: 'get'/);
});
test("the old mapping would have produced the old sentence for this task, so this check can fail", () => {
    const refusal = notSubmittedRefusal(5, { taskId: 10, action: "claim" });
    assert.ok(refusal);
    // The old branch did not look at the status at all: it returned this for every
    // state, Completed included. Both sentences are compared, not assumed.
    assert.notEqual(refusal.error, OLD_NOT_SUBMITTED.error);
    assert.notEqual(refusal.fix, OLD_NOT_SUBMITTED.fix);
    assert.doesNotMatch(OLD_NOT_SUBMITTED.fix, /Completed/);
});
test("the escrow's own NotSubmitted revert no longer claims there is no submission", () => {
    const revert = new Error("ContractFunctionExecutionError: The contract function \"claimVerifiedTask\" reverted with the following signature:\nNotSubmitted()");
    const parsed = parseContractError(revert);
    assert.notEqual(parsed.error, OLD_NOT_SUBMITTED.error);
    assert.doesNotMatch(parsed.error, /no submission yet/i);
    assert.doesNotMatch(parsed.fix, /Have the worker submit first/i);
    assert.match(parsed.error, /not in a Submitted state/);
    assert.match(parsed.fix, /corven_task\(\{ action: 'get'/);
    assert.equal(parsed.retryable, false);
});
test("a Funded task is the one state that does tell the worker to submit", () => {
    const refusal = notSubmittedRefusal(2, { taskId: 4, action: "claim" });
    assert.ok(refusal);
    assert.match(refusal.error, /Task #4 is Funded/);
    assert.match(refusal.fix, /action: 'submit'/);
});
test("a Submitted task is not refused here: the escrow decides the rest", () => {
    assert.equal(notSubmittedRefusal(3, { taskId: 1, action: "claim" }), null);
});
test("a status that could not be read falls back to the revert's own meaning, with no state invented", () => {
    const fallback = unknownStateRefusal("claim");
    assert.match(fallback.error, /not in a Submitted state/);
    assert.doesNotMatch(fallback.error, /Completed|Funded|Disputed/);
    assert.doesNotMatch(fallback.fix, /action: 'submit'/);
    const unknown = notSubmittedRefusal(undefined, { taskId: 7, action: "claim" });
    assert.ok(unknown);
    assert.equal(unknown.error, fallback.error);
});
test("a Failed task is not told to reclaim an escrow the escrow already returned", () => {
    // failTask pays the client inside the same call, and refundExpiredTask only
    // accepts a funded task, so pointing a Failed task at refund sends the caller
    // into NotActionable. The old text did exactly that.
    const refusal = notSubmittedRefusal(6, { taskId: 9, action: "claim" });
    assert.ok(refusal);
    assert.match(refusal.error, /Failed/);
    assert.doesNotMatch(refusal.fix, /action: 'refund'/);
    assert.match(refusal.cause, /returned the escrow to the client/);
    assert.match(refusal.fix, /NotActionable/);
});
test("a Funded task past its deadline is where refund is the right instruction", () => {
    const refusal = notSubmittedRefusal(2, { taskId: 11, action: "claim" });
    assert.ok(refusal);
    assert.match(refusal.fix, /action: 'refund'/);
    assert.match(refusal.fix, /Cancelled/);
});
test("no refusal points at a tool that is not registered", () => {
    // corven_get_client_tasks exists only in prose; the registered read is
    // corven_task({ action: 'list' }).
    for (let status = 0; status <= 8; status++) {
        const refusal = notSubmittedRefusal(status, { taskId: 3, action: "claim" });
        if (!refusal)
            continue;
        assert.doesNotMatch(refusal.fix, /corven_get_client_tasks/, `status ${status} names a tool that does not exist`);
    }
});
test("every other terminal state names itself rather than a generic failure", () => {
    const expectations = [
        [1, /Created/],
        [4, /Disputed/],
        [7, /Cancelled/],
        [8, /Settled/],
    ];
    for (const [status, pattern] of expectations) {
        const refusal = notSubmittedRefusal(status, { taskId: 12, action: "claim" });
        assert.ok(refusal, `status ${status} must be refused`);
        assert.match(refusal.error, pattern);
        assert.doesNotMatch(refusal.fix, /action: 'submit'/, `status ${status} must not be told to submit`);
    }
});
