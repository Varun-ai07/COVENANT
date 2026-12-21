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

  return {
    score: Number(score),
    issuedAt,
    nonce,
    deliverableHash,
    threshold: Number(threshold),
    signer:
      words > WORDS
        ? (`0x${body.slice(64 * WORDS + 24, 64 * (WORDS + 1))}` as Address)
        : null,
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
