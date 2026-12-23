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
import { encodeEventTopics, encodeFunctionData, type Hex } from "viem";
import { buildSubscriptions } from "../src/lib/event-watcher.js";
import { decodeVerdictRecord, VERDICT_RECORD_ABI } from "../src/lib/verdict-record.js";

import { test as nodeTest } from "node:test";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");

const escrowArtifact = JSON.parse(
  readFileSync(join(HERE, "..", "src", "abis", "CovenantEscrow.json"), "utf8"),
);
const escrowAbi: any[] = escrowArtifact.abi;
const escrowSource = readFileSync(
  join(REPO, "contracts", "contracts", "v5", "core", "CovenantEscrow.sol"),
  "utf8",
);
const arbitrationAbi: any[] = JSON.parse(
  readFileSync(join(HERE, "..", "src", "abis", "CovenantArbitration.json"), "utf8"),
).abi;
const identityAbi: any[] = JSON.parse(
  readFileSync(join(HERE, "..", "src", "abis", "CovenantIdentity.json"), "utf8"),
).abi;

const topicOf = (item: any): Hex =>
  encodeEventTopics({ abi: [item] })[0] as Hex;

// ─── 1 & 2: the watcher's events are the artifact's events ──────────────────

test("every watcher subscription is an event entry of the shipped artifact", () => {
  const subscriptions = buildSubscriptions();
  assert.ok(subscriptions.length >= 5, "the watcher lost its subscriptions");

  for (const subscription of subscriptions) {
    const abi = subscription.contractKey === "CovenantEscrow" ? escrowAbi : null;
    if (!abi) continue; // identity and arbitration events are pinned the same way elsewhere

    const item = abi.find((entry) => entry.type === "event" && entry.name === subscription.name);
    assert.ok(item, `the escrow artifact has no ${subscription.name} event`);
    assert.equal(
      topicOf(subscription.eventAbiItem),
      topicOf(item),
      `${subscription.name}: the watched topic is not the artifact's topic`,
    );
    assert.deepEqual(
      subscription.eventAbiItem,
      item,
      `${subscription.name}: the watched ABI entry is not the artifact's entry`,
    );
  }
});

/**
 * The escrow events the watcher does not subscribe to, named one by one.
 *
 * A subscription whose event does not exist is caught by the test above. This is the
 * other class: an event that exists and is watched by nobody, which stays silent -
 * including for an event the contract grows later. Anything new in the artifact that
 * is neither watched nor named here fails this check, so the decision has to be made
 * rather than defaulted into silence.
 */
const DELIBERATELY_UNWATCHED = new Set([
  // money and lifecycle. These are not redundant with the watched set:
  // TaskFunded/TaskFailed/TaskCancelled/TaskClaimedByWorker all land on a task the
  // watcher already tracks by taskId, and each is read back from getTask. Disputes
  // are the exception and are watched (TaskDisputed, DisputeCreated, DisputeRuled,
  // RulingChallenged, AppealResolved, DisputeVoided): a party has no other way to
  // learn that a dispute was filed against it, that a ruling it can challenge
  // exists, or that the dispute was voided while the task stayed frozen.
  // The brief's commitment, emitted at submission so it survives the metaHash
  // overwrite. Nothing acts on it as a live signal: the verifier reads it at the
  // submission block it already has, and an agent that wants the commitment for a
  // task it cares about reads it by taskId from that block's logs rather than from
  // a feed it would have to keep in sync. Watching it would duplicate a value the
  // escrow already carries in the task's own history.
  "TaskBriefBound",
  "TaskFunded",
  "TaskFailed",
  "TaskCancelled",
  "TaskClaimedByWorker",
  "BatchSettled",
  "RefundIssued",
  "EmergencyWithdraw",
  "ReputationUpdateSkipped",
  // configuration and administration, not activity an agent acts on.
  "VerifierUpdated",
  "VerificationThresholdUpdated",
  // proxy and inherited plumbing.
  "AdminChanged",
  "BeaconUpgraded",
  "Upgraded",
  "OwnershipTransferred",
  "Initialized",
  "Paused",
  "Unpaused",
  "EIP712DomainChanged",
]);

/**
 * The verdict record the contract declares, in order.
 *
 * This is the one failure the four decoders are structurally unable to see: they read
 * five words and an optional sixth, so a field appended after `signer` is silently
 * ignored and a field inserted before it would be read as the signer. The ABI is the
 * only thing that knows the real order, so the order is asserted here, against the
 * artifact, with no chain and no RPC.
 */
const VERDICT_RECORD_FIELDS = ["score", "issuedAt", "nonce", "deliverableHash", "threshold"];

test("the escrow's getVerdict returns the fields the reader knows, in order", () => {
  const entry = escrowAbi.find((e) => e.type === "function" && e.name === "getVerdict");
  assert.ok(entry, "the escrow artifact has no getVerdict");

  const components = entry.outputs[0].components as { name: string; type: string }[];
  const names = components.map((component) => component.name);
  const types = components.map((component) => component.type);

  assert.deepEqual(types, ["uint8", "uint64", "uint256", "bytes32", "uint8", "address"].slice(0, names.length));

  if (names.length === VERDICT_RECORD_FIELDS.length) {
    assert.deepEqual(names, VERDICT_RECORD_FIELDS, "the live shape, five fields, in this order");
    return;
  }

  assert.deepEqual(
    names,
    [...VERDICT_RECORD_FIELDS, "signer"],
    "the queued shape: the five fields, then signer. A seventh field, a rename or a reorder has to be handled here and in all four readers before it can ship.",
  );
});

test("the watcher covers every escrow event except the ones named above", () => {
  const watched = new Set(
    buildSubscriptions()
      .filter((subscription) => subscription.contractKey === "CovenantEscrow")
      .map((subscription) => subscription.name),
  );

  const declared = escrowAbi
    .filter((entry) => entry.type === "event")
    .map((entry) => entry.name as string);

  const unwatched = declared.filter((name) => !watched.has(name)).sort();
  assert.deepEqual(
    unwatched,
    [...DELIBERATELY_UNWATCHED].sort(),
    "an escrow event is neither watched nor named as deliberately unwatched",
  );
});

/**
 * The arbitration and identity events the watcher does not subscribe to.
 *
 * Same rule as the escrow's list: an event that exists and is watched by nobody stays
 * silent, so every one of them is decided here instead of defaulted into silence. The
 * reasons come from the contracts, not from taste:
 *
 *   - DisputeSettled is the arbitration side of a settlement that lands as the escrow's
 *     TaskSettled in the same transaction, with the same payouts and the same final
 *     clientBps (settleDispute reads finalClientBps before it pays). DisputeStakesReleased
 *     is emitted beside it in that same call.
 *   - DisputeVoidedAfterWindow is emitted in the same call as DisputeVoided, which is
 *     watched; it adds only the window value that was in force.
 *   - DisputeStaked is a party funding its own side of a dispute it filed or was named
 *     in; the running stakes are read back from getDispute.
 *   - ReputationRootUpdated anchors an off-chain score for an oracle. No contract reads
 *     reputationRoot, and reputationOf is the per-agent answer, so no agent acts on it.
 *   - AgentDeactivated, AgentMetadataUpdated, StakeIncreased and StakeWithdrawn are
 *     self-initiated: only the agent's own owner can call them.
 *   - CapabilityGranted/CapabilityRevoked and ReputationAuthorityUpdated are read at the
 *     point of use (match, hire, settlement), not acted on by a watcher.
 *   - configuration, proxy plumbing and emergency admin are not activity an agent acts on.
 */
const DELIBERATELY_UNWATCHED_ARBITRATION = new Set([
  "DisputeStaked",
  "DisputeSettled",
  "DisputeStakesReleased",
  "DisputeVoidedAfterWindow",
  "ArbiterBondPosted",
  "ArbiterBondWithdrawn",
  "DisputeVoidWindowUpdated",
  "RulingDelayUpdated",
  "EmergencyWithdraw",
  "OwnershipTransferred",
  "Initialized",
  "Paused",
  "Unpaused",
  "AdminChanged",
  "BeaconUpgraded",
  "Upgraded",
]);

const DELIBERATELY_UNWATCHED_IDENTITY = new Set([
  "AgentDeactivated",
  "AgentMetadataUpdated",
  "StakeIncreased",
  "StakeWithdrawn",
  "CapabilityGranted",
  "CapabilityRevoked",
  "ReputationAuthorityUpdated",
  "ReputationRootUpdated",
  "EmergencyWithdraw",
  "OwnershipTransferred",
  "Initialized",
  "Paused",
  "Unpaused",
  "AdminChanged",
  "BeaconUpgraded",
  "Upgraded",
]);

/**
 * Every event a contract declares is either watched or named as deliberately unwatched.
 * A new event in either artifact fails this until someone decides about it.
 */
function assertCoverage(contractKey: string, abi: any[], named: Set<string>): void {
  const watched = new Set(
    buildSubscriptions()
      .filter((subscription) => subscription.contractKey === contractKey)
      .map((subscription) => subscription.name),
  );
  const declared = abi
    .filter((entry) => entry.type === "event")
    .map((entry) => entry.name as string);
  const unwatched = declared.filter((name) => !watched.has(name)).sort();
  assert.deepEqual(
    unwatched,
    [...named].sort(),
    `${contractKey}: an event is neither watched nor named as deliberately unwatched`,
  );
}

test("the watcher covers every arbitration event except the ones named above", () => {
  assertCoverage("CovenantArbitration", arbitrationAbi, DELIBERATELY_UNWATCHED_ARBITRATION);
});

test("the watcher covers every identity event except the ones named above", () => {
  assertCoverage("CovenantIdentity", identityAbi, DELIBERATELY_UNWATCHED_IDENTITY);
});

/**
 * The dispute transitions a party has to act on, in the order the contract allows them.
 *
 * These are the events an agent cannot reconstruct from anything it already watches:
 * a dispute filed on the escrow alone, a ruling that opens a challenge window, the
 * challenge that freezes settlement, the appeal that fixes the final split, and the
 * void that closes a dispute while leaving the escrow task Disputed.
 */
test("the dispute transitions a party must act on are watched", () => {
  const watched = new Set(buildSubscriptions().map((subscription) => subscription.name));
  for (const name of [
    "TaskDisputed",
    "DisputeCreated",
    "DisputeRuled",
    "RulingChallenged",
    "AppealResolved",
    "DisputeVoided",
  ]) {
    assert.ok(watched.has(name), `${name} is a dispute transition nobody is told about`);
  }
  // Settlement is the escrow's event, and watching both would report one payout twice.
  assert.ok(!watched.has("DisputeSettled"), "DisputeSettled duplicates TaskSettled");
  assert.ok(watched.has("TaskSettled"), "TaskSettled is how a settlement is reported");
});

test("the two events that say money can move are watched", () => {
  const watched = new Set(buildSubscriptions().map((s) => s.name));
  assert.ok(watched.has("VerdictSubmitted"), "VerdictSubmitted is what makes a release possible");
  assert.ok(watched.has("TaskSettled"), "TaskSettled is the split a dispute actually paid out");
});

test("the watcher subscribes to SubmissionAttested with the indexed fields the contract emits", () => {
  const attestation = buildSubscriptions().find((s) => s.name === "SubmissionAttested");
  assert.ok(attestation, "the watcher does not subscribe to SubmissionAttested");
  assert.equal(attestation.contractKey, "CovenantEscrow");

  const indexed = (attestation.eventAbiItem.inputs ?? [])
    .filter((input: any) => input.indexed)
    .map((input: any) => input.name);
  assert.deepEqual(indexed, ["taskId", "worker"]);

  const fields = (attestation.eventAbiItem.inputs ?? []).map((input: any) => input.name);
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
  assert.deepEqual(legacy.inputs.map((i: any) => i.type), ["uint256", "bytes32"]);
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
    abi: escrowAbi as any,
    functionName: "submitWork",
    args: [1n, struct, "https://github.com/Varun-ai07/COVENANT", ".", "0x", "0x"] as any,
  });

  // The selector the live escrow answers (it reverts NotFunded for an unknown task,
  // which is how we know the function is there). The legacy selector is 0x0a9eeded.
  assert.equal(data.slice(0, 10), "0x4159ee57");
  assert.notEqual(data.slice(0, 10), "0x0a9eeded");
});

// ─── 4: getVerdict in both arities ──────────────────────────────────────────

const word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, "0");

/**
 * The cases are not written here. fixtures/verdict-records.json holds the raw return
 * values and the fields each must decode to, and the same file is loaded by the SDK,
 * the CLI and the Python suite, so the four decoders cannot drift apart quietly.
 */
const fixtures = JSON.parse(
  readFileSync(join(HERE, "..", "..", "fixtures", "verdict-records.json"), "utf8"),
) as {
  cases: {
    name: string;
    note: string;
    raw: string;
    refused?: boolean;
    expect?: {
      score: number;
      issuedAt: string;
      nonce: string;
      deliverableHash: string;
      threshold: number;
      signer: string | null;
    };
  }[];
};

for (const fixture of fixtures.cases) {
  test(`fixture ${fixture.name}: ${fixture.note}`, () => {
    if (fixture.refused) {
      assert.throws(() => decodeVerdictRecord(fixture.raw as Hex), /getVerdict returned/);
      return;
    }
    const record = decodeVerdictRecord(fixture.raw as Hex);
    const expected = fixture.expect!;
    assert.equal(record.score, expected.score);
    assert.equal(record.issuedAt.toString(), expected.issuedAt);
    assert.equal(record.nonce.toString(), expected.nonce);
    assert.equal(record.deliverableHash, expected.deliverableHash);
    assert.equal(record.threshold, expected.threshold);
    assert.equal(record.signer, expected.signer);
  });
}

test("the reader encodes getVerdict through the five-field view both implementations answer", () => {
  const data = encodeFunctionData({
    abi: VERDICT_RECORD_ABI,
    functionName: "getVerdict",
    args: [31n],
  });
  assert.equal(data.slice(0, 10), "0x33f3e74b");
});
