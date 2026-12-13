/**
 * Pure scoring helpers for corven_match.
 *
 * Kept free of network/store imports so they can be unit tested directly.
 */

// Documented relative importance: capability 30 / success 20 / price 15 /
// reputation 55. These add up to 120, so using them as raw weights produced
// match scores up to 1.2 (120%). They are normalised here so the weighted
// total is a true 0..1 score while keeping the documented ratio.
export const DOCUMENTED_WEIGHTS = {
  capability: 30,
  successRate: 20,
  price: 15,
  reputation: 55,
} as const;

const WEIGHT_SUM = Object.values(DOCUMENTED_WEIGHTS).reduce((a, b) => a + b, 0);

export const W_CAPABILITY = DOCUMENTED_WEIGHTS.capability / WEIGHT_SUM;
export const W_SUCCESS_RATE = DOCUMENTED_WEIGHTS.successRate / WEIGHT_SUM;
export const W_PRICE = DOCUMENTED_WEIGHTS.price / WEIGHT_SUM;
export const W_REPUTATION = DOCUMENTED_WEIGHTS.reputation / WEIGHT_SUM;
export const MAX_REPUTATION = 1000;

export function capabilityMatchScore(agentCaps: string[], requiredCaps: string[]): number {
  if (requiredCaps.length === 0) return 1;
  const agentSet = new Set(agentCaps.map((c) => c.toLowerCase()));
  const matched = requiredCaps.filter((c) => agentSet.has(c.toLowerCase()));
  return matched.length / requiredCaps.length;
}

export function successRateScore(completed: number, failed: number): number {
  const total = completed + failed;
  if (total === 0) return 0.5;
  return completed / total;
}

export function priceCompetitivenessScore(stakeWei: bigint, maxStakeWei: bigint): number {
  if (maxStakeWei === 0n) return 0.5;
  return Number((stakeWei * 10000n) / maxStakeWei) / 10000;
}

/**
 * Weights for the V5 record. V5 CovenantIdentity has no price, no
 * tasksCompleted and no capabilities array, so the V5 score drops success rate
 * and keeps the three fields the contract actually stores: capability grants,
 * stake (skin in the game) and reputation. 30 + 15 + 55 = 100, so the result is
 * a real 0..1 score with no renormalisation.
 */
export const V5_WEIGHTS = {
  capability: 30,
  stake: 15,
  reputation: 55,
} as const;

const V5_WEIGHT_SUM = Object.values(V5_WEIGHTS).reduce((a, b) => a + b, 0);

export function computeV5MatchScore(factors: {
  capabilityMatch: number;
  stakeCompetitiveness: number;
  reputation: number;
}): number {
  const raw =
    (factors.capabilityMatch * V5_WEIGHTS.capability +
      factors.stakeCompetitiveness * V5_WEIGHTS.stake +
      factors.reputation * V5_WEIGHTS.reputation) /
    V5_WEIGHT_SUM;
  return Math.min(1, Math.max(0, raw));
}

export function reputationScore(reputation: number): number {
  return Math.min(Math.max(reputation, 0) / MAX_REPUTATION, 1);
}

/**
 * Combine the four factor scores (each 0..1) into a final match score.
 * Clamped to 0..1, so no combination of inputs can push the score above 100%.
 */
export function computeMatchScore(factors: {
  capabilityMatch: number;
  successRate: number;
  priceCompetitiveness: number;
  reputation: number;
}): number {
  const raw =
    factors.capabilityMatch * W_CAPABILITY +
    factors.successRate * W_SUCCESS_RATE +
    factors.priceCompetitiveness * W_PRICE +
    factors.reputation * W_REPUTATION;
  return Math.min(1, Math.max(0, raw));
}
