/**
 * Read the escrow's verdict record in whichever shape the proxy answers.
 *
 * `getVerdict` returns a struct, and that struct grew a field in a521864. The
 * escrow deployed on Base Sepolia today returns five words - score, issuedAt,
 * nonce, deliverableHash, threshold - and the implementation queued in the Safe at
 * nonce 7 appends `signer` and returns six. One ABI can only describe one of them:
 * against the live proxy a six-field ABI throws before reading a single field, and
 * a five-field one silently drops the signer after the upgrade.
 *
 * So the call is encoded through the five-field view, which both implementations
 * answer, and the raw return is decoded here. A sixth word is the signer.
 *
 * `signer === null` means the escrow does not record a verdict signer yet; the zero
 * address means it does, and that verdict predates the field, which the upgraded
 * contract treats as not passing.
 */
import {
  type Address,
  type Hex,
  type PublicClient,
  decodeAbiParameters,
  encodeFunctionData,
} from "viem";
import type { VerdictRecord } from "./types.js";

/** The five fields, as a callable view both implementations answer. */
export const VERDICT_RECORD_ABI = [
  {
    name: "getVerdict",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "taskId", type: "uint256" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "score", type: "uint8" },
          { name: "issuedAt", type: "uint64" },
          { name: "nonce", type: "uint256" },
          { name: "deliverableHash", type: "bytes32" },
          { name: "threshold", type: "uint8" },
        ],
      },
    ],
  },
] as const;

const WORDS = 5;

/** Decode a raw `getVerdict` return value in either arity. */
export function decodeVerdictRecord(raw: Hex): VerdictRecord {
  const body = raw.startsWith("0x") ? raw.slice(2) : raw;

  // A body that is not a whole number of words is a truncated or corrupted answer,
  // and rounding it down would read a six-word return missing half a word as the
  // five-word shape with no signer - the one case the reader cannot tell from a
  // healthy pre-upgrade proxy.
  if (body.length % 64 !== 0) {
    throw new Error(
      `getVerdict returned a body of ${body.length} hex characters, which is not a whole number of words`,
    );
  }
  const words = body.length / 64;

  if (words < WORDS) {
    throw new Error(
      `getVerdict returned ${words} word(s), expected at least ${WORDS}: this is not a verdict record`,
    );
  }

  const [score, issuedAt, nonce, deliverableHash, threshold] = decodeAbiParameters(
    [{ type: "uint8" }, { type: "uint64" }, { type: "uint256" }, { type: "bytes32" }, { type: "uint8" }],
    `0x${body.slice(0, 64 * WORDS)}` as Hex,
  );

  // Widths are checked because a decoder will not do it for us: viem reads a uint8 as
  // whatever the word holds, and Python's int has no width at all. A garbage-high score
  // matters beyond tidiness: the auto-verifier keeps a recorded verdict when it is at or
  // above the bar, so an impossible score would make it stop scoring rather than lower a
  // passing verdict.
  if (Number(score) > 100) {
    throw new Error(`getVerdict returned a score of ${Number(score)}, which is not a score out of 100`);
  }
  if (Number(threshold) > 100) {
    throw new Error(`getVerdict returned a threshold of ${Number(threshold)}, which is not a bar out of 100`);
  }
  if (issuedAt >= 1n << 64n) {
    throw new Error(`getVerdict returned issuedAt ${issuedAt}, which does not fit a uint64`);
  }

  // The signer is the low 20 bytes of the sixth word. An address word carries zeros
  // in its high 12 bytes; anything else there is not an address, and reading the low
  // 20 bytes anyway would invent a signer out of a corrupted word.
  let signer: Address | null = null;
  if (words > WORDS) {
    const word = body.slice(64 * WORDS, 64 * (WORDS + 1));
    if (!/^0{24}$/.test(word.slice(0, 24))) {
      throw new Error(
        "getVerdict returned a sixth word whose high 12 bytes are not zero: that is not a signer address",
      );
    }
    signer = `0x${word.slice(24)}` as Address;
  }

  return {
    score: Number(score),
    issuedAt,
    nonce,
    deliverableHash,
    threshold: Number(threshold),
    signer,
  };
}

/** Read the verdict on record for a task from whichever implementation is live. */
export async function readVerdictRecord(
  client: Pick<PublicClient, "call">,
  escrow: Address,
  taskId: bigint,
): Promise<VerdictRecord> {
  const data = encodeFunctionData({
    abi: VERDICT_RECORD_ABI,
    functionName: "getVerdict",
    args: [taskId],
  });
  const { data: raw } = await client.call({ to: escrow, data });
  return decodeVerdictRecord((raw ?? "0x") as Hex);
}
