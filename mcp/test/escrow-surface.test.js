/**
 * The tool layer's view of the escrow, pinned to the two things it can be wrong about.
 *
 * The escrow on Base Sepolia has been upgraded twice, and the second upgrade is not
 * live yet: the Safe queue holds `upgradeToAndCall` for the escrow at nonce 7 and for
 * the arbitration at nonce 8, each with one of two confirmations. So there are two
 * states to be right about, and the same proxy answers `getVerdict` with five words
 * today and six after nonce 7 executes.
 *
 * These checks pin the parts a build can settle without a chain:
 *
 *   1. every event the watcher subscribes to is an entry of the shipped artifact, so
 *      a topic cannot drift from the contract the package describes;
 *   2. the attestation event is subscribed at all, since that log is the only portable
 *      record of a submission;
 *   3. the legacy `submitWork(uint256,bytes32)` in the shipped ABI is the reverting
 *      stub the contract declares, not a callable path, and nothing in the tool layer
 *      resolves to it;
 *   4. `getVerdict` decodes in both arities, and says which one it read.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeEventTopics, encodeFunctionData } from "viem";
import { buildSubscriptions } from "../src/lib/event-watcher.js";
import { decodeVerdictRecord, VERDICT_RECORD_ABI } from "../src/lib/verdict-record.js";
import { test as nodeTest } from "node:test";
const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const escrowArtifact = JSON.parse(readFileSync(join(HERE, "..", "src", "abis", "CovenantEscrow.json"), "utf8"));
const escrowAbi = escrowArtifact.abi;
const escrowSource = readFileSync(join(REPO, "contracts", "contracts", "v5", "core", "CovenantEscrow.sol"), "utf8");
const topicOf = (item) => encodeEventTopics({ abi: [item] })[0];
// ─── 1 & 2: the watcher's events are the artifact's events ──────────────────
test("every watcher subscription is an event entry of the shipped artifact", () => {
    const subscriptions = buildSubscriptions();
    assert.ok(subscriptions.length >= 5, "the watcher lost its subscriptions");
    for (const subscription of subscriptions) {
        const abi = subscription.contractKey === "CovenantEscrow" ? escrowAbi : null;
        if (!abi)
            continue; // identity and arbitration events are pinned the same way elsewhere
        const item = abi.find((entry) => entry.type === "event" && entry.name === subscription.name);
        assert.ok(item, `the escrow artifact has no ${subscription.name} event`);
        assert.equal(topicOf(subscription.eventAbiItem), topicOf(item), `${subscription.name}: the watched topic is not the artifact's topic`);
        assert.deepEqual(subscription.eventAbiItem, item, `${subscription.name}: the watched ABI entry is not the artifact's entry`);
    }
});
test("the watcher subscribes to SubmissionAttested with the indexed fields the contract emits", () => {
    const attestation = buildSubscriptions().find((s) => s.name === "SubmissionAttested");
    assert.ok(attestation, "the watcher does not subscribe to SubmissionAttested");
    assert.equal(attestation.contractKey, "CovenantEscrow");
    const indexed = (attestation.eventAbiItem.inputs ?? [])
        .filter((input) => input.indexed)
        .map((input) => input.name);
    assert.deepEqual(indexed, ["taskId", "worker"]);
    const fields = (attestation.eventAbiItem.inputs ?? []).map((input) => input.name);
    assert.deepEqual(fields, [
        "taskId",
        "worker",
        "attestationHash",
        "attestation",
        "repoUrl",
        "path",
        "keyMaterial",
        "workerSignature",
    ]);
});
// ─── 3: the legacy submitWork is a stub, not a path ─────────────────────────
test("the shipped ABI carries both submitWork overloads and the legacy one is the reverting stub", () => {
    const overloads = escrowAbi.filter((e) => e.type === "function" && e.name === "submitWork");
    assert.equal(overloads.length, 2, "the escrow ABI should carry both submitWork overloads");
    const legacy = overloads.find((e) => e.inputs.length === 2);
    assert.ok(legacy, "the legacy submitWork(uint256,bytes32) entry is gone from the shipped ABI");
    assert.deepEqual(legacy.inputs.map((i) => i.type), ["uint256", "bytes32"]);
    assert.equal(legacy.stateMutability, "pure");
    assert.deepEqual(legacy.outputs, []);
    const attested = overloads.find((e) => e.inputs.length === 6);
    assert.ok(attested, "the attestation submitWork entry is gone from the shipped ABI");
    assert.equal(attested.stateMutability, "nonpayable");
});
test("the contract's legacy submitWork body is a bare revert with a named error", () => {
    const start = escrowSource.indexOf("function submitWork(uint256, bytes32)");
    assert.ok(start > 0, "the legacy submitWork stub is gone from the contract source");
    const body = escrowSource.slice(start, escrowSource.indexOf("}", start) + 1);
    assert.match(body, /revert AttestationRequired\(\)/);
    // Nothing else in it: no state write, no call, no event.
    assert.equal(body.match(/;/g)?.length, 1);
});
test("the tool layer resolves submitWork to the attestation form, never the legacy one", () => {
    const struct = {
        version: 1,
        taskId: 1n,
        chainId: 84532n,
        escrow: "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61",
        worker: "0x0000000000000000000000000000000000000001",
        commit: `0x${"11".repeat(20)}`,
        repoHash: `0x${"00".repeat(32)}`,
        pathHash: `0x${"00".repeat(32)}`,
        artifactHash: `0x${"00".repeat(32)}`,
        keyFingerprint: `0x${"00".repeat(32)}`,
        keyScheme: 1,
        issuedAt: 0n,
    };
    const data = encodeFunctionData({
        abi: escrowAbi,
        functionName: "submitWork",
        args: [1n, struct, "https://github.com/Varun-ai07/COVENANT", ".", "0x", "0x"],
    });
    // The selector the live escrow answers (it reverts NotFunded for an unknown task,
    // which is how we know the function is there). The legacy selector is 0x0a9eeded.
    assert.equal(data.slice(0, 10), "0x4159ee57");
    assert.notEqual(data.slice(0, 10), "0x0a9eeded");
});
// ─── 4: getVerdict in both arities ──────────────────────────────────────────
const word = (value) => BigInt(value).toString(16).padStart(64, "0");
const addressWord = (address) => address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const fiveWords = "0x" +
    word(95) + // score
    word(1797781143) + // issuedAt
    word(1) + // nonce
    "01" + "4c".repeat(31) + // deliverableHash
    word(70); // threshold
const sixWords = fiveWords + addressWord("0x7BCE5BaA1953295D207b26f4D78Bec7dc9B931E0");
test("a five-word verdict record reads with no signer, which is the live escrow today", () => {
    const record = decodeVerdictRecord(fiveWords);
    assert.equal(record.score, 95);
    assert.equal(record.issuedAt, 1797781143n);
    assert.equal(record.nonce, 1n);
    assert.equal(record.threshold, 70);
    assert.equal(record.signer, null);
});
test("a six-word verdict record reads its signer, which is the queued upgrade", () => {
    const record = decodeVerdictRecord(sixWords);
    assert.equal(record.score, 95);
    assert.equal(record.threshold, 70);
    assert.equal(record.signer, "0x7bce5baa1953295d207b26f4d78bec7dc9b931e0");
});
test("a zero signer is an address, not a missing field", () => {
    const record = decodeVerdictRecord((sixWords.slice(0, -40) + "00".repeat(20)));
    assert.equal(record.signer, "0x0000000000000000000000000000000000000000");
});
test("a short return value is refused rather than padded into a failing verdict", () => {
    assert.throws(() => decodeVerdictRecord(fiveWords.slice(0, -64)), /not a verdict record/);
});
test("the reader encodes getVerdict through the five-field view both implementations answer", () => {
    const data = encodeFunctionData({
        abi: VERDICT_RECORD_ABI,
        functionName: "getVerdict",
        args: [31n],
    });
    assert.equal(data.slice(0, 10), "0x33f3e74b");
});
