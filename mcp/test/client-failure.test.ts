/**
 * Client failure tests — what a tool reports when the world is broken.
 *
 * Each case is something a user hits for real: the node is down, the RPC serves a
 * different chain than the addresses belong to, the ABI is older than the
 * deployment, a task id is not a number, an agent name is empty or spoofed, or the
 * node simply never answers.
 *
 * The rule these tests enforce: a failure comes back as a structured error that
 * says what actually happened, never as a crash and never as a success.
 */
import assert from "node:assert/strict";
import { createPublicClient, http } from "viem";
import {
  describeClientError,
  parseTaskId,
  normalizeAgentName,
  withTimeout,
  contractMissing,
} from "../src/lib/clientErrors.js";
import { parseContractError } from "../src/lib/formatResponse.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// ── RPC unreachable ─────────────────────────────────────────────

test("an unreachable RPC is reported as a connection failure and is retryable", () => {
  const described = describeClientError(new Error("connect ECONNREFUSED 127.0.0.1:8545"), "reading task 1");
  assert.match(described.error, /Cannot reach the RPC/);
  assert.equal(described.retryable, true);
  assert.match(described.fix, /RPC_URL/);
});

test("a real dead endpoint produces the same classification, not a crash", async () => {
  // Port 1 on loopback: nothing listens, so viem fails at the transport layer.
  const client = createPublicClient({ transport: http("http://127.0.0.1:1", { retryCount: 0, timeout: 2000 }) });
  let described;
  try {
    await client.getBlockNumber();
    assert.fail("the dead endpoint answered, which should be impossible");
  } catch (error) {
    described = describeClientError(error, "reading the block number");
  }
  assert.match(described.error, /Cannot reach the RPC|did not answer in time/);
  assert.equal(described.retryable, true);
});

// ── wrong chain id / stale deployment ──────────────────────────

test("a chain that has no contract at the configured address is named as a configuration problem", async () => {
  // A reachable node is not needed: getCode on a dead port fails, so the helper
  // reports the connection, and the classification of a missing contract is
  // checked directly below.
  const described = describeClientError(
    new Error('returned no data ("0x")'),
    "reading task 7"
  );
  assert.match(described.error, /No COVENANT contract answered/);
  assert.equal(described.retryable, false);
  assert.match(described.fix, /RPC_URL and the contract addresses/);
});

test("contractMissing flags an address with no code on the connected chain", async () => {
  const stub = { getCode: async () => "0x" };
  const missing = await contractMissing(stub, "0x000000000000000000000000000000000000dEaD");
  assert.ok(missing, "an address with no code must be reported");
  assert.equal(missing?.retryable, false);

  const present = await contractMissing({ getCode: async () => "0x60806040" }, "0x000000000000000000000000000000000000dEaD");
  assert.equal(present, null, "an address with code must pass the check");
});

test("a wallet and RPC on different chains is reported as a chain mismatch", () => {
  const described = describeClientError(
    new Error("The current chain of the wallet (id: 84532) does not match the target chain for the transaction (id: 31337)"),
    "sending createTask"
  );
  assert.match(described.error, /different chains/);
  assert.equal(described.retryable, false);
});

// ── stale ABI ──────────────────────────────────────────────────

test("a function missing from the bundled ABI is reported as a version mismatch", () => {
  const described = describeClientError(
    new Error('Function "submitVerdict" not found on ABI.\nMake sure you are using the correct ABI and that it exists on your contract.'),
    "calling corven_task"
  );
  assert.match(described.error, /does not have the function/);
  assert.equal(described.retryable, false);
  assert.match(described.fix, /npm run build/);
});

// ── task ids ───────────────────────────────────────────────────

test("a task id beyond the safe integer range is refused instead of silently rounded", () => {
  const parsed = parseTaskId(9007199254740993);
  assert.equal(parsed.ok, false);
  assert.match(parsed.ok === false ? parsed.error.cause : "", /cannot be represented exactly/);
});

test("a task id beyond uint64 is accepted, because the contract's id is uint256", () => {
  const parsed = parseTaskId("18446744073709551616"); // 2^64
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ok === true ? parsed.value : 0n, 18446744073709551616n);
});

test("a task id past uint256, or in a shape the encoder would misread, is refused", () => {
  for (const raw of ["115792089237316195423570985008687907853269984665640564039457584007913129639936", "1e18", "0x10", "-1", "1.5", "", " ", null, undefined, {}, "12abc"]) {
    const parsed = parseTaskId(raw);
    assert.equal(parsed.ok, false, `${String(raw)} should be refused`);
    assert.equal(parsed.ok === false ? parsed.error.retryable : true, false);
  }
});

test("ordinary ids parse in every shape a host sends", () => {
  assert.equal(parseTaskId("12").ok && (parseTaskId("12") as { value: bigint }).value, 12n);
  assert.equal(parseTaskId(12).ok && (parseTaskId(12) as { value: bigint }).value, 12n);
  assert.equal(parseTaskId(12n).ok && (parseTaskId(12n) as { value: bigint }).value, 12n);
  assert.equal(parseTaskId(" 12 ").ok, true);
  assert.equal(parseTaskId("0").ok, true);
});

// ── agent names ────────────────────────────────────────────────

test("an empty or whitespace-only agent name is refused", () => {
  for (const raw of ["", "   ", "\t\n", undefined, null, 42]) {
    const parsed = normalizeAgentName(raw);
    assert.equal(parsed.ok, false, `${JSON.stringify(raw)} should be refused`);
  }
});

test("unicode names are accepted and normalised, so two spellings cannot pretend to be different agents", () => {
  const plain = normalizeAgentName("  market   scout ");
  assert.equal(plain.ok, true);
  assert.equal(plain.ok === true ? plain.value : "", "market scout");

  const unicode = normalizeAgentName("エージェント・スカウト");
  assert.equal(unicode.ok, true, "a non-ASCII name must be accepted");

  // NFC: the same name typed with a combining accent normalises to one form.
  const composed = normalizeAgentName("caf\u00e9");
  const combining = normalizeAgentName("cafe\u0301");
  assert.equal(composed.ok && combining.ok, true);
  assert.equal(composed.ok === true ? composed.value : "", combining.ok === true ? combining.value : "-");
});

test("control characters and absurdly long names are refused", () => {
  assert.equal(normalizeAgentName("bad\u0000name").ok, false);
  assert.equal(normalizeAgentName("x".repeat(65)).ok, false);
});

// ── timeouts ───────────────────────────────────────────────────

test("a call that never answers is cut off with a timeout instead of hanging the tool", async () => {
  const never = new Promise<string>(() => {});
  const started = Date.now();
  await assert.rejects(() => withTimeout(never, 50, "corven_task"), /timed out after 50ms/);
  assert.ok(Date.now() - started < 2000);
});

test("a timeout is classified as retryable, not as a protocol error", () => {
  const described = describeClientError(new Error("corven_task timed out after 20000ms"), "reading task 3");
  assert.match(described.error, /did not answer in time/);
  assert.equal(described.retryable, true);
});

test("withTimeout passes a settled value through and does not delay it", async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 50), 7);
  await assert.rejects(() => withTimeout(Promise.reject(new Error("boom")), 50), /boom/);
});

// ── the tool-level wrapper keeps reporting structured errors ────

test("the shared error parser no longer calls an unreachable RPC a failed transaction", () => {
  const parsed = parseContractError(new Error("connect ECONNREFUSED 127.0.0.1:8545"));
  assert.equal(parsed.success, false);
  assert.match(parsed.error, /Cannot reach the RPC/);
  assert.equal(parsed.retryable, true);
});

test("the shared error parser still explains a contract revert", () => {
  const parsed = parseContractError(new Error("reverted with custom error 'InsufficientStake()'"));
  assert.equal(parsed.success, false);
  assert.match(parsed.error, /does not have enough ETH/);
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}\n      ${(err as Error).message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} checks passed`);
if (failed > 0) process.exit(1);
