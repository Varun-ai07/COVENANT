/**
 * The verifier verdict: the one thing that lets CovenantEscrow release money.
 *
 * The escrow will not pay a worker unless it holds a verdict signed by its
 * `verifier` address whose score is at or above `verificationThreshold`. The
 * signature is EIP-712 typed data over:
 *
 *   Verdict(uint256 taskId, address worker, bytes32 deliverableHash,
 *           uint16 score, uint256 nonce, uint64 issuedAt)
 *
 * domain: { name: "CovenantEscrow", version: "5", chainId, verifyingContract }
 *
 * taskId + deliverableHash bind the verdict to one submission, and the nonce must
 * strictly increase per task, so a verdict cannot be replayed or reused on another
 * task. This module is the single place that defines that struct on the client
 * side; it must stay byte-for-byte in step with CovenantEscrow.VERDICT_TYPEHASH.
 */
import type { Address, Hex } from "viem";

/**
 * The score a deliverable must reach to be releasable.
 *
 * This is the verifier's own pass floor (PASS_BAND_MIN in ./verify.ts), and the
 * escrow's CovenantEscrow.PASS_SCORE is the same number: one pass line in both
 * places, asserted equal by contracts/test/verdict-band-invariant.test.cjs. It is
 * deliberately not the old 70: a 75 clears 70 and is not a pass in the verifier's
 * book, and the contract must not pay for a score the verifier did not call a pass.
 */
export const VERDICT_THRESHOLD = 80;

export const VERDICT_DOMAIN_NAME = "CovenantEscrow";
export const VERDICT_DOMAIN_VERSION = "5";

export const VERDICT_TYPES = {
  Verdict: [
    { name: "taskId", type: "uint256" },
    { name: "worker", type: "address" },
    { name: "deliverableHash", type: "bytes32" },
    { name: "score", type: "uint16" },
    { name: "nonce", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;

export interface VerdictInput {
  taskId: bigint;
  worker: Address;
  deliverableHash: Hex;
  score: number;
  nonce: bigint;
  issuedAt: bigint;
}

export interface VerdictPayload extends VerdictInput {
  signature: Hex;
  passed: boolean;
}

export function verdictDomain(chainId: number, escrow: Address) {
  return {
    name: VERDICT_DOMAIN_NAME,
    version: VERDICT_DOMAIN_VERSION,
    chainId,
    verifyingContract: escrow,
  } as const;
}

/**
 * Normalise a 0-100 score and decide the verdict.
 * Anything below the threshold is recorded on chain as a failing verdict: it is
 * still evidence, it just cannot release money.
 */
export function classifyScore(score: number, threshold = VERDICT_THRESHOLD): "pass" | "partial" | "fail" {
  if (score >= threshold) return "pass";
  if (score >= 40) return "partial";
  return "fail";
}

/** The next nonce for a task. Strictly increasing is what stops replays. */
export function nextNonce(previousNonce: bigint): bigint {
  return previousNonce + 1n;
}

export function clampScore(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function buildVerdictMessage(input: {
  taskId: bigint;
  worker: Address;
  deliverableHash: Hex;
  score: number;
  nonce: bigint;
  issuedAt: bigint;
}): VerdictInput {
  return {
    taskId: input.taskId,
    worker: input.worker,
    deliverableHash: input.deliverableHash,
    score: clampScore(input.score),
    nonce: input.nonce,
    issuedAt: input.issuedAt,
  };
}
