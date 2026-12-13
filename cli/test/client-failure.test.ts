import { describe, it, expect } from "vitest";
import {
  describeClientError,
  exitCodeFor,
  parseTaskId,
  requireTaskId,
  EXIT,
  ClientInputError,
} from "../src/lib/clientErrors.js";

/**
 * The CLI has to fail the way a shell can act on: a readable sentence and an exit
 * code that says whether retrying or fixing the config is the right move.
 *
 * These cover the six failures a user actually hits: the node is down, the RPC
 * serves another chain, no contract sits at the configured address, the ABI is
 * older than the deployment, the task id is not a uint256, and the node never
 * answers.
 */

describe("client failure classification", () => {
  it("reports an unreachable RPC as retryable, with exit code 3", () => {
    const error = new Error("connect ECONNREFUSED 127.0.0.1:8545");
    const described = describeClientError(error, "reading task 1");
    expect(described.error).toMatch(/Cannot reach the RPC/);
    expect(described.retryable).toBe(true);
    expect(exitCodeFor(error)).toBe(EXIT.NETWORK);
  });

  it("reports a timeout as retryable, with exit code 3", () => {
    const error = new Error("request timed out after 20000ms");
    expect(describeClientError(error).error).toMatch(/did not answer in time/);
    expect(exitCodeFor(error)).toBe(EXIT.NETWORK);
  });

  it("reports a wallet on another chain as a configuration problem, with exit code 4", () => {
    const error = new Error(
      "The current chain of the wallet (id: 84532) does not match the target chain for the transaction (id: 31337)"
    );
    expect(describeClientError(error).error).toMatch(/different chains/);
    expect(exitCodeFor(error)).toBe(EXIT.CONFIG);
  });

  it("reports a missing contract at the configured address as configuration, with exit code 4", () => {
    const error = new Error('returned no data ("0x")');
    expect(describeClientError(error).error).toMatch(/No COVENANT contract answered/);
    expect(exitCodeFor(error)).toBe(EXIT.CONFIG);
  });

  it("reports a stale ABI as configuration, with exit code 4", () => {
    const error = new Error('Function "submitVerdict" not found on ABI.');
    expect(describeClientError(error).error).toMatch(/does not have the function/);
    expect(exitCodeFor(error)).toBe(EXIT.CONFIG);
  });

  it("never calls an unreachable node a failed transaction", () => {
    const described = describeClientError(new Error("fetch failed"));
    expect(described.error).not.toMatch(/Transaction failed/);
  });
});

describe("task ids", () => {
  it("accepts an id beyond uint64, because the contract's id is uint256", () => {
    const parsed = parseTaskId("18446744073709551616");
    expect(parsed.ok).toBe(true);
    expect(parsed.ok === true ? parsed.value : 0n).toBe(18446744073709551616n);
  });

  it("refuses an id a double would round instead of guessing", () => {
    // 2^53 + 1: parseInt would return 9007199254740992 and read the wrong task.
    const parsed = parseTaskId("9007199254740993");
    expect(parsed.ok).toBe(true);
    expect(parsed.ok === true ? parsed.value : 0n).toBe(9007199254740993n);
    // Deliberately passed as a Number, which has already lost the precision:
    // the point is that a lossy Number is refused rather than read as a task id.
    // eslint-disable-next-line no-loss-of-precision
    expect(parseTaskId(9007199254740993).ok).toBe(false);
  });

  it("refuses the shapes an encoder would misread", () => {
    for (const raw of ["1e18", "0x10", "-1", "1.5", "", " ", "12abc", null, undefined, {}, []]) {
      expect(parseTaskId(raw).ok, `${String(raw)} should be refused`).toBe(false);
    }
  });

  it("throws a ClientInputError with exit code 2, not a bare Error", () => {
    try {
      requireTaskId("nope");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ClientInputError);
      const described = (error as ClientInputError).clientError;
      expect(described.error).toMatch(/taskId must be a whole number/);
      expect(exitCodeFor(error)).toBe(EXIT.INPUT);
    }
  });

  it("passes ordinary ids through as bigint", () => {
    expect(requireTaskId("12")).toBe(12n);
    expect(requireTaskId(" 12 ")).toBe(12n);
    expect(requireTaskId(12n)).toBe(12n);
  });
});
