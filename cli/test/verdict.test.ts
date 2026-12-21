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
import { readFileSync } from "node:fs";
import { encodeFunctionData, type Hex } from "viem";
import { decodeVerdictRecord, VERDICT_RECORD_ABI } from "../src/verdict.js";

const word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, "0");

/**
 * The cases live in fixtures/verdict-records.json, loaded by the mcp, SDK and Python
 * suites too: the decode exists in four places because each package installs on its
 * own, and this file is what keeps them from drifting apart.
 */
const fixtures = JSON.parse(
  readFileSync(new URL("../../fixtures/verdict-records.json", import.meta.url), "utf8"),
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

describe("decodeVerdictRecord", () => {
  for (const fixture of fixtures.cases) {
    it(`fixture ${fixture.name}: ${fixture.note}`, () => {
      if (fixture.refused) {
        expect(() => decodeVerdictRecord(fixture.raw as Hex)).toThrow(/not a verdict record/);
        return;
      }
      const record = decodeVerdictRecord(fixture.raw as Hex);
      const expected = fixture.expect!;
      expect(record.score).toBe(expected.score);
      expect(record.issuedAt.toString()).toBe(expected.issuedAt);
      expect(record.nonce.toString()).toBe(expected.nonce);
      expect(record.deliverableHash).toBe(expected.deliverableHash);
      expect(record.threshold).toBe(expected.threshold);
      expect(record.signer).toBe(expected.signer);
    });
  }

  it("encodes getVerdict through the five-field view both implementations answer", () => {
    const data = encodeFunctionData({ abi: VERDICT_RECORD_ABI, functionName: "getVerdict", args: [31n] });
    expect(data.slice(0, 10)).toBe("0x33f3e74b");
  });
});
