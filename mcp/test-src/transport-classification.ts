/**
 * A transport failure is not a chain mismatch.
 *
 * The classifier tested the message text for /chain...id: /, and viem hangs a
 * line like "Chain: Base Sepolia (id: 84532)" off almost every error it produces.
 * Proved on the live stack: an RPC answering 429 and an RPC at 127.0.0.1:1 with
 * nothing listening both came back as "The wallet and the RPC are on different
 * chains ... retryable false". The caller was told not to retry a write that never
 * reached the chain, so a signed verdict was dropped and the task stayed Submitted
 * with its money in escrow.
 *
 * These checks assert the classification and the retryable flag, not the wording,
 * so a rewording does not break them. The first two fail on the old classifier.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { createPublicClient, http } from "viem";
import { describeClientError } from "../src/lib/clientErrors.js";
import { classifyWriteError } from "../src/lib/retry-write.js";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

// The dump viem produced on the live run: a contract call that never got past the
// endpoint, carrying the chain line that made the old pattern match.
const THROTTLED = new Error(
  [
    "ContractFunctionExecutionError: HTTP request failed.",
    "",
    "URL: https://sepolia.base.org",
    'Request body: {"method":"eth_sendRawTransaction","params":["0x02f8..."]}',
    "",
    "Details: Request failed with status code 429 Too Many Requests",
    "Status: 429",
    "Chain: Base Sepolia (id: 84532)",
    "Version: viem@2.58.13",
  ].join("\n")
);

const REFUSED = new Error(
  [
    "ContractFunctionExecutionError: HTTP request failed.",
    "",
    "URL: http://127.0.0.1:1",
    "Details: connect ECONNREFUSED 127.0.0.1:1",
    "Chain: Base Sepolia (id: 84532)",
    "Version: viem@2.58.13",
  ].join("\n")
);

const CHAIN_MISMATCH = Object.assign(
  new Error('Chain mismatch: Expected "Base Sepolia" but received "Ethereum".'),
  { name: "ChainMismatchError" }
);

test("a 429 is retryable and is not reported as a chain mismatch", () => {
  const described = describeClientError(THROTTLED, "recording a verdict");
  assert.equal(described.retryable, true);
  assert.doesNotMatch(described.error, /different chains/i);
  assert.doesNotMatch(described.fix, /PRIVATE_KEY/);
  // The honest part: nothing was sent, so the same call can go again.
  assert.match(described.cause, /nothing reached the chain/i);
});

test("a genuine ChainMismatchError still reports a chain mismatch, and is still not retryable", () => {
  const described = describeClientError(CHAIN_MISMATCH, "sending a transaction");
  assert.match(described.error, /different chains/i);
  assert.equal(described.retryable, false);
});

test("a connection refusal is retryable and is not a chain mismatch either", () => {
  const described = describeClientError(REFUSED, "sending a transaction");
  assert.equal(described.retryable, true);
  assert.doesNotMatch(described.error, /different chains/i);
});

test("a real dead endpoint is classified the same way, not as a chain problem", async () => {
  // Port 1 on loopback: nothing listens, so viem fails at the transport layer.
  // The client carries a chain, which is what put the chain line in the dump.
  const client = createPublicClient({ transport: http("http://127.0.0.1:1", { retryCount: 0, timeout: 2000 }) });
  let described;
  try {
    await client.getBlockNumber();
    assert.fail("the dead endpoint answered, which should be impossible");
  } catch (error) {
    described = describeClientError(error, "reading the block number");
  }
  assert.equal(described.retryable, true);
  assert.doesNotMatch(described.error, /different chains/i);
});

test("the retry loop agrees: a 429 is transport, a revert is an answer", () => {
  assert.equal(classifyWriteError(THROTTLED), "transport");
  assert.equal(
    classifyWriteError(new Error('ContractFunctionExecutionError: reverted with the following signature: NotSubmitted()')),
    "revert"
  );
});
