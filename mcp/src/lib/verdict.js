/** The score a deliverable must reach to be releasable. Mirrors the on-chain default. */
export const VERDICT_THRESHOLD = 70;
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
};
export function verdictDomain(chainId, escrow) {
    return {
        name: VERDICT_DOMAIN_NAME,
        version: VERDICT_DOMAIN_VERSION,
        chainId,
        verifyingContract: escrow,
    };
}
/**
 * Normalise a 0-100 score and decide the verdict.
 * Anything below the threshold is recorded on chain as a failing verdict: it is
 * still evidence, it just cannot release money.
 */
export function classifyScore(score, threshold = VERDICT_THRESHOLD) {
    if (score >= threshold)
        return "pass";
    if (score >= 40)
        return "partial";
    return "fail";
}
/** The next nonce for a task. Strictly increasing is what stops replays. */
export function nextNonce(previousNonce) {
    return previousNonce + 1n;
}
export function clampScore(score) {
    if (!Number.isFinite(score))
        return 0;
    return Math.max(0, Math.min(100, Math.round(score)));
}
export function buildVerdictMessage(input) {
    return {
        taskId: input.taskId,
        worker: input.worker,
        deliverableHash: input.deliverableHash,
        score: clampScore(input.score),
        nonce: input.nonce,
        issuedAt: input.issuedAt,
    };
}
