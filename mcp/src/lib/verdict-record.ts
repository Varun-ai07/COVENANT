/**
 * The escrow's verdict record, read in a shape both deployed implementations answer.
 *
 * `getVerdict` returns a struct, and that struct grew a field. The escrow live on
 * Base Sepolia today (implementation 0x68DBC81C, the attestation upgrade) returns
 * five words: score, issuedAt, nonce, deliverableHash, threshold. The implementation
 * waiting in the Safe queue at nonce 7 (commit a521864) appends `signer`, so it
 * returns six.
 *
 * A published ABI can only describe one of those. Against the live escrow a
 * six-field ABI throws `Position 191 is out of bounds` before any field is read, and
 * a five-field ABI silently drops the signer after the upgrade. Neither is a
 * property of the caller's code, so the arity is settled here once, from the
 * returned bytes: the five fields every implementation answers, plus the signer
 * when the sixth word is there.
 *
 * `signer === null` therefore means "this escrow does not record a verdict signer
 * yet", and the zero address means "it does, and this verdict predates the field"
 * (which the upgraded contract treats as not passing). Do not read null as "no
 * verdict": a verdict with score 0 and a zero deliverable hash is the empty record.
 */
import {
  type Address,
  type Hex,
  type PublicClient,
  decodeAbiParameters,
  encodeFunctionData,
} from "viem";

/**
 * The five fields, as a callable view. Encoding `getVerdict` through this ABI and
 * decoding the answer by hand is what makes one reader correct for both states.
 */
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

export interface OnChainVerdictRecord {
  /** Score out of 100. 0 with a zero deliverableHash and issuedAt means no verdict. */
  score: number;
  issuedAt: bigint;
  nonce: bigint;
  deliverableHash: Hex;
  /** The bar in force when the verdict was accepted, not the live threshold. */
  threshold: number;
  /** The address that signed it, or null on an implementation that does not record one. */
  signer: Address | null;
}

const WORDS = 5;

/**
 * Decode a raw `getVerdict` return value in either arity.
 *
 * Five words are required; a sixth is the signer. Anything shorter is not a verdict
 * record and is refused rather than padded with zeroes, because a padded record
 * reads as a failing verdict on a task that may have none.
 */
export function decodeVerdictRecord(raw: Hex): OnChainVerdictRecord {
  const body = raw.startsWith("0x") ? raw.slice(2) : raw;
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

  const signer =
    words >= WORDS + 1
      ? (`0x${body.slice(64 * WORDS + 24, 64 * (WORDS + 1))}` as Address)
      : null;

  return {
    score: Number(score),
    issuedAt,
    nonce,
    deliverableHash,
    threshold: Number(threshold),
    signer,
  };
}

/**
 * Read the verdict on record for a task from whichever escrow implementation is
 * behind the proxy right now.
 */
export async function readVerdictRecord(
  client: Pick<PublicClient, "call">,
  escrow: Address,
  taskId: bigint,
): Promise<OnChainVerdictRecord> {
  const data = encodeFunctionData({
    abi: VERDICT_RECORD_ABI,
    functionName: "getVerdict",
    args: [taskId],
  });

  const { data: raw } = await client.call({ to: escrow, data });
  return decodeVerdictRecord((raw ?? "0x") as Hex);
}
