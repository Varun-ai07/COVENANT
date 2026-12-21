/**
 * getVerdict, in both of the shapes the escrow answers with.
 *
 * The struct grew a `signer` field in a521864, which is queued behind Safe nonce 7.
 * The proxy therefore returns five words today and six after it executes, and one
 * ABI cannot describe both: a six-field ABI throws against the live proxy, and a
 * five-field one drops the signer after the upgrade. verdict.ts reads the raw
 * return instead. These checks pin that it does, and that a short return is refused
 * rather than padded into a failing verdict.
 */
import { describe, it, expect } from "vitest";
import { encodeFunctionData, type Hex } from "viem";
import { decodeVerdictRecord, readVerdictRecord, VERDICT_RECORD_ABI } from "../src/verdict.js";

const word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, "0");
const addressWord = (address: string) => address.toLowerCase().replace(/^0x/, "").padStart(64, "0");

const FIVE =
  "0x" +
  word(95) +
  word(1797781143) +
  word(1) +
  "01" +
  "4c".repeat(31) +
  word(70);

const SIGNER = "0x7bce5baa1953295d207b26f4d78bec7dc9b931e0";
const SIX = FIVE + addressWord(SIGNER);

describe("decodeVerdictRecord", () => {
  it("reads a five-word record as the live escrow returns it, with no signer", () => {
    const record = decodeVerdictRecord(FIVE as Hex);
    expect(record.score).toBe(95);
    expect(record.issuedAt).toBe(1797781143n);
    expect(record.nonce).toBe(1n);
    expect(record.threshold).toBe(70);
    expect(record.signer).toBeNull();
  });

  it("reads the signer from a six-word record, which is the queued upgrade", () => {
    const record = decodeVerdictRecord(SIX as Hex);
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
});

describe("readVerdictRecord", () => {
  it("encodes getVerdict through the five-field view both implementations answer", async () => {
    const calls: unknown[] = [];
    const client = {
      call: async (args: unknown) => {
        calls.push(args);
        return { data: SIX as Hex };
      },
    };

    const record = await readVerdictRecord(client as never, "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61", 31n);

    expect(record.signer).toBe(SIGNER);
    const expected = encodeFunctionData({ abi: VERDICT_RECORD_ABI, functionName: "getVerdict", args: [31n] });
    expect((calls[0] as { data: string }).data).toBe(expected);
    expect(expected.slice(0, 10)).toBe("0x33f3e74b");
  });
});
