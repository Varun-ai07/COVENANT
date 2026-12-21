/**
 * Read the escrow's verdict record in whichever shape the proxy answers.
 *
 * `getVerdict` returns a struct that grew a `signer` field in a521864, which is
 * queued behind Safe nonce 7. The escrow deployed today answers five words; the
 * queued implementation answers six. The shipped ABI can only describe one of
 * them, and it describes six, so reading through it throws against the live proxy
 * ("Position 191 is out of bounds") before any field is read.
 *
 * The call is therefore encoded through the five-field view both implementations
 * answer, and the raw return is decoded here. A sixth word is the signer, and null
 * means the escrow does not record one yet.
 */
import {
  decodeAbiParameters,
  encodeFunctionData,
  type Address,
  type Hex,
} from "viem";
import { getPublicClient } from "./config.js";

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

export interface VerdictRecordOnChain {
  score: number;
  issuedAt: bigint;
  nonce: bigint;
  deliverableHash: Hex;
  threshold: number;
  signer: Address | null;
}

const WORDS = 5;

/** Decode a raw `getVerdict` return value in either arity. */
export function decodeVerdictRecord(raw: Hex): VerdictRecordOnChain {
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
  escrow: Address,
  taskId: bigint,
): Promise<VerdictRecordOnChain> {
  const client = getPublicClient();
  const data = encodeFunctionData({
    abi: VERDICT_RECORD_ABI,
    functionName: "getVerdict",
    args: [taskId],
  });
  const { data: raw } = await client.call({ to: escrow, data });
  return decodeVerdictRecord((raw ?? "0x") as Hex);
}
