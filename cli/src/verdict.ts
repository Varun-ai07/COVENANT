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
