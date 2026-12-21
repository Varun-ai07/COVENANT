/**
 * getVerdict, in both of the shapes the escrow answers with.
 *
 * The struct grew a `signer` field in a521864, queued behind Safe nonce 7, so the
 * proxy returns five words today and six after it executes. The shipped ABI
 * describes six, and reading the live proxy through it throws "Position 191 is out
 * of bounds" before a single field is read. verdict.ts reads the raw return
 * instead; these checks pin that, and that a short return is refused rather than
 * padded into a verdict that reads as failing.
 */
import { describe, it, expect } from "vitest";
import { encodeFunctionData, type Hex } from "viem";
import { decodeVerdictRecord, VERDICT_RECORD_ABI } from "../src/verdict.js";

const word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, "0");
const addressWord = (address: string) => address.toLowerCase().replace(/^0x/, "").padStart(64, "0");

const FIVE = ("0x" +
  word(95) +
  word(1797781143) +
  word(1) +
  "01" +
  "4c".repeat(31) +
  word(70)) as Hex;

const SIGNER = "0x7bce5baa1953295d207b26f4d78bec7dc9b931e0";
const SIX = (FIVE + addressWord(SIGNER)) as Hex;

describe("decodeVerdictRecord", () => {
  it("reads a five-word record as the live escrow returns it, with no signer", () => {
    const record = decodeVerdictRecord(FIVE);
    expect(record.score).toBe(95);
    expect(record.issuedAt).toBe(1797781143n);
    expect(record.nonce).toBe(1n);
    expect(record.threshold).toBe(70);
    expect(record.signer).toBeNull();
  });

  it("reads the signer from a six-word record, which is the queued upgrade", () => {
    const record = decodeVerdictRecord(SIX);
    expect(record.score).toBe(95);
    expect(record.threshold).toBe(70);
    expect(record.signer).toBe(SIGNER);
  });

  it("treats a zero sixth word as an address, not a missing field", () => {
    const record = decodeVerdictRecord((SIX.slice(0, -40) + "00".repeat(20)) as Hex);
    expect(record.signer).toBe("0x0000000000000000000000000000000000000000");
  });

  it("refuses a return value that is not a verdict record", () => {
    expect(() => decodeVerdictRecord(FIVE.slice(0, -64) as Hex)).toThrow(/not a verdict record/);
  });

  it("encodes getVerdict through the five-field view both implementations answer", () => {
    const data = encodeFunctionData({ abi: VERDICT_RECORD_ABI, functionName: "getVerdict", args: [31n] });
    expect(data.slice(0, 10)).toBe("0x33f3e74b");
  });
});
