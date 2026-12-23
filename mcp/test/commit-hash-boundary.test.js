/**
 * A commit hash that is not a commit hash is refused at the boundary.
 *
 * deliverable.ts used to replace a commit of the wrong length with twenty zero
 * bytes and carry on. The struct stayed well-formed, so nothing failed locally;
 * the malformed value travelled to the escrow, which reverted InvalidAttestation,
 * and the tool reported "the contract rejected this call: the contract function
 * submitWork reverted ... This is not a connectivity failure" with no field named
 * and no reason decoded. The caller's input was wrong; the tool has to say so.
 *
 * These checks fail on the old code: parseCommitHash and requireCommitHash did not
 * exist, and structOf returned a struct with a zero commit instead of refusing.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { ClientInputError } from "../src/lib/clientErrors.js";
import { parseContractError } from "../src/lib/formatResponse.js";
import { parseCommitHash, requireCommitHash, structOf } from "../src/lib/deliverable.js";
const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};
const GOOD = "9f2c1b8e4d6a05f37c9e2b1a4d8f6c3e7b0a5d21";
const SHORT = "9f2c1b8e4d6a05f37c9e2b1a4d8f6c3e7b0a5d2"; // 39 characters
test("a 39-character commit hash is refused, and the refusal names the field and the expected length", () => {
    assert.equal(SHORT.length, 39);
    const parsed = parseCommitHash(SHORT);
    assert.equal(parsed.ok, false);
    if (parsed.ok)
        return;
    assert.match(parsed.error.error, /\bcommit\b/);
    assert.match(parsed.error.cause, /40 hexadecimal characters/);
    assert.match(parsed.error.cause, /39 characters/);
    assert.match(parsed.error.fix, /40-character commit id/);
    assert.equal(parsed.error.retryable, false);
});
test("the refusal reaches the caller through the same path the tool reports errors on", () => {
    let thrown;
    try {
        requireCommitHash(SHORT);
    }
    catch (error) {
        thrown = error;
    }
    assert.ok(thrown instanceof ClientInputError, "the boundary must refuse with a ClientInputError, not a plain Error");
    const reported = parseContractError(thrown);
    assert.equal(reported.success, false);
    assert.match(reported.error, /\bcommit\b/);
    assert.doesNotMatch(reported.error, /connectivity/i);
    assert.equal(reported.retryable, false);
});
test("the struct refuses the same value instead of zeroing it, so nothing downstream can hash a zero commit", () => {
    // The old behaviour, stated so the difference is visible: a malformed commit
    // became 0x0000... and the struct was still produced.
    assert.throws(() => structOf({ repoUrl: "https://github.com/worker/delivered", commit: SHORT }), (error) => error instanceof ClientInputError && /commit/.test(error.clientError.error));
});
test("a commit of the right length is accepted, with or without the 0x prefix", () => {
    assert.deepEqual(parseCommitHash(GOOD), { ok: true, value: GOOD });
    assert.deepEqual(parseCommitHash(`0x${GOOD.toUpperCase()}`), { ok: true, value: GOOD });
    const struct = structOf({ repoUrl: "https://github.com/worker/delivered", commit: GOOD });
    assert.equal(struct.commit, `0x${GOOD}`);
});
test("a record with no commit at all still hashes deterministically", () => {
    // A partial record is not a malformed one: it keeps the zero commit, and
    // resolveAttestedDeliverable is where a submission without a commit is refused.
    const struct = structOf({ repoUrl: "https://github.com/worker/delivered", commit: "" });
    assert.equal(struct.commit, `0x${"00".repeat(20)}`);
});
test("non-hex and oversized values are refused too, naming what arrived", () => {
    const notHex = parseCommitHash("z".repeat(40));
    assert.equal(notHex.ok, false);
    if (!notHex.ok)
        assert.match(notHex.error.cause, /not all hexadecimal/);
    const tooLong = parseCommitHash(`${GOOD}ab`);
    assert.equal(tooLong.ok, false);
    if (!tooLong.ok)
        assert.match(tooLong.error.cause, /42 characters/);
    const missing = parseCommitHash(undefined);
    assert.equal(missing.ok, false);
});
