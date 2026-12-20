/**
 * The two signals a monitor needs for a stake that can be taken away, and what
 * each one actually means on V5.
 *
 * Kept free of the client graph (no viem client, no dashboard, no subgraph) so
 * the mapping can be tested without a node and without pulling in the UI
 * dependencies.
 */
import { keccak256, toHex } from "viem";

/**
 * The reasons CovenantEscrow writes when it moves an agent's reputation. A
 * decrease is a penalty and the reason says which one, so the alert needs no
 * threshold picked by hand: the contract names the cause.
 *
 * Read from CovenantEscrow: REASON_TASK_COMPLETED, REASON_TASK_FAILED,
 * REASON_TASK_EXPIRED, REASON_DISPUTE_SETTLED.
 */
export const REPUTATION_REASONS: Record<string, string> = {
  [keccak256(toHex("TASK_COMPLETED"))]: "task completed",
  [keccak256(toHex("TASK_FAILED"))]: "task failed",
  [keccak256(toHex("TASK_EXPIRED"))]: "task expired",
  [keccak256(toHex("DISPUTE_SETTLED"))]: "dispute settled",
};

export function reasonLabel(reason: string): string {
  return REPUTATION_REASONS[reason.toLowerCase()] ?? `unrecognised reason ${reason}`;
}

/**
 * A reputation change, as the contract reports it. Every negative delta comes
 * from a penalty path, so the size says how hard the penalty was, not whether
 * it happened.
 */
export function describeReputationChange(previous: bigint, next: bigint, delta: bigint, reason: string) {
  return {
    penalty: delta < 0n,
    reason: reasonLabel(reason),
    previous: previous.toString(),
    next: next.toString(),
    delta: delta.toString(),
  };
}

/**
 * What a party got back against what it staked. V5 has no dedicated slash event:
 * CovenantArbitration moves STAKE_SLASH_BPS of the losing side's dispute stake
 * to the winner when the dispute settles, so the forfeit is only visible by
 * comparing one staker's stake with that staker's payout. The two payouts still
 * sum to the two stakes, which is why watching the totals shows nothing.
 */
export function slashFromRelease(staked: bigint, released: bigint): bigint {
  return staked > released ? staked - released : 0n;
}
