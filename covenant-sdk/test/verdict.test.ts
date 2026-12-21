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
import { readFileSync } from "node:fs";
import { encodeFunctionData, type Hex } from "viem";
import { decodeVerdictRecord, readVerdictRecord, VERDICT_RECORD_ABI } from "../src/verdict.js";

const _word = (value: bigint | number) => BigInt(value).toString(16).padStart(64, "0");

/**
 * The cases live in fixtures/verdict-records.json, loaded by the mcp, CLI and Python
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
        expect(() => decodeVerdictRecord(fixture.raw as Hex)).toThrow(/getVerdict returned/);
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
});

describe("readVerdictRecord", () => {
  it("encodes getVerdict through the five-field view both implementations answer", async () => {
    const six = fixtures.cases.find((c) => c.name === "queued-six-words")!;
    const calls: unknown[] = [];
    const client = {
      call: async (args: unknown) => {
        calls.push(args);
        return { data: six.raw as Hex };
      },
    };

    const record = await readVerdictRecord(client as never, "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61", 31n);

    expect(record.signer).toBe(six.expect!.signer);
    const expected = encodeFunctionData({ abi: VERDICT_RECORD_ABI, functionName: "getVerdict", args: [31n] });
    expect((calls[0] as { data: string }).data).toBe(expected);
    expect(expected.slice(0, 10)).toBe("0x33f3e74b");
  });
});
