/**
 * Regression tests for the corven_match scoring maths.
 *
 * The bug: the documented weights (30/20/15/55) sum to 120, so a perfect worker
 * scored 1.2 — i.e. 120/100. Scores must stay inside 0..100.
 */
import assert from "node:assert/strict";
import { DOCUMENTED_WEIGHTS, W_CAPABILITY, W_SUCCESS_RATE, W_PRICE, W_REPUTATION, capabilityMatchScore, successRateScore, reputationScore, computeMatchScore, V5_WEIGHTS, computeV5MatchScore, } from "../src/lib/match-score.js";
// Every check is a node:test subtest, so the runner emits one TAP line per check
// with the name it already had. `node --test` is the form the verifier executes;
// a chain of `tsx test/x.test.ts && ...` is a loader, not a runner, so the engine
// refused to run it at all.
import { test as nodeTest } from "node:test";
const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};
test("documented weights are 30/20/15/55", () => {
    assert.deepEqual(DOCUMENTED_WEIGHTS, { capability: 30, successRate: 20, price: 15, reputation: 55 });
});
test("normalised weights sum to 1", () => {
    const sum = W_CAPABILITY + W_SUCCESS_RATE + W_PRICE + W_REPUTATION;
    assert.ok(Math.abs(sum - 1) < 1e-12, `weights sum to ${sum}`);
});
test("weights keep the documented ratio", () => {
    assert.ok(Math.abs(W_CAPABILITY / W_REPUTATION - 30 / 55) < 1e-12);
    assert.ok(Math.abs(W_SUCCESS_RATE / W_PRICE - 20 / 15) < 1e-12);
});
test("a perfect worker scores exactly 100, not 120", () => {
    const score = computeMatchScore({
        capabilityMatch: 1,
        successRate: 1,
        priceCompetitiveness: 1,
        reputation: 1,
    });
    assert.equal(score, 1);
    assert.equal(Math.round(score * 100), 100);
});
test("the old un-normalised weights would have produced 120 (regression guard)", () => {
    const oldWeights = 0.3 + 0.2 + 0.15 + 0.55;
    assert.ok(Math.abs(oldWeights - 1.2) < 1e-9, `old weights summed to ${oldWeights}`);
    assert.ok(oldWeights > 1, "the old weights were over 100%");
    assert.ok(computeMatchScore({ capabilityMatch: 1, successRate: 1, priceCompetitiveness: 1, reputation: 1 }) < oldWeights);
});
test("every factor contributes its normalised weight", () => {
    const base = { capabilityMatch: 0, successRate: 0, priceCompetitiveness: 0, reputation: 0 };
    assert.ok(Math.abs(computeMatchScore({ ...base, capabilityMatch: 1 }) - W_CAPABILITY) < 1e-12);
    assert.ok(Math.abs(computeMatchScore({ ...base, successRate: 1 }) - W_SUCCESS_RATE) < 1e-12);
    assert.ok(Math.abs(computeMatchScore({ ...base, priceCompetitiveness: 1 }) - W_PRICE) < 1e-12);
    assert.ok(Math.abs(computeMatchScore({ ...base, reputation: 1 }) - W_REPUTATION) < 1e-12);
});
test("scores never leave 0..100 for random workers", () => {
    let worst = 0;
    for (let i = 0; i < 20000; i++) {
        const factors = {
            capabilityMatch: Math.random(),
            successRate: Math.random(),
            priceCompetitiveness: Math.random(),
            reputation: Math.random(),
        };
        const score = computeMatchScore(factors);
        worst = Math.max(worst, score);
        assert.ok(score >= 0 && score <= 1, `score out of range: ${score}`);
    }
    assert.ok(worst <= 1, `worst score was ${worst}`);
});
test("out-of-range inputs are clamped, not amplified", () => {
    assert.equal(computeMatchScore({ capabilityMatch: 2, successRate: 2, priceCompetitiveness: 2, reputation: 2 }), 1);
    assert.equal(computeMatchScore({ capabilityMatch: -1, successRate: -1, priceCompetitiveness: -1, reputation: -1 }), 0);
});
test("reputation above the 1000 cap cannot overflow", () => {
    assert.equal(reputationScore(99999), 1);
    assert.equal(reputationScore(-5), 0);
});
test("capability matching is case-insensitive and handles empty requirements", () => {
    assert.equal(capabilityMatchScore(["Python", "Code-Review"], ["python"]), 1);
    assert.equal(capabilityMatchScore(["python"], ["python", "solidity"]), 0.5);
    assert.equal(capabilityMatchScore(["python"], []), 1);
});
test("success rate handles a brand-new worker", () => {
    assert.equal(successRateScore(0, 0), 0.5);
    assert.equal(successRateScore(3, 1), 0.75);
});
// ── V5 scoring ────────────────────────────────────────────────
// V5 CovenantIdentity stores (owner, stake, reputation, registeredAt,
// lastActivity, active, metadataRoot). There is no tasksCompleted, no
// capabilities array and no price, so the V5 score is capability grants +
// stake + reputation.
test("V5 weights are 30/15/55 and sum to exactly 100", () => {
    assert.deepEqual(V5_WEIGHTS, { capability: 30, stake: 15, reputation: 55 });
    const sum = V5_WEIGHTS.capability + V5_WEIGHTS.stake + V5_WEIGHTS.reputation;
    assert.equal(sum, 100);
});
test("a V5 perfect worker scores exactly 1", () => {
    const score = computeV5MatchScore({
        capabilityMatch: 1,
        stakeCompetitiveness: 1,
        reputation: 1,
    });
    assert.equal(score, 1);
});
test("V5 score with no capability and no reputation is the stake share", () => {
    const score = computeV5MatchScore({
        capabilityMatch: 0,
        stakeCompetitiveness: 1,
        reputation: 0,
    });
    assert.ok(Math.abs(score - 0.15) < 1e-12, `got ${score}`);
});
test("V5 scores stay inside 0..100", () => {
    for (let i = 0; i < 5000; i++) {
        const score = computeV5MatchScore({
            capabilityMatch: Math.random(),
            stakeCompetitiveness: Math.random(),
            reputation: Math.random(),
        });
        assert.ok(score >= 0 && score <= 1, `score out of range: ${score}`);
    }
    assert.equal(computeV5MatchScore({ capabilityMatch: 9, stakeCompetitiveness: 9, reputation: 9 }), 1);
    assert.equal(computeV5MatchScore({ capabilityMatch: -9, stakeCompetitiveness: -9, reputation: -9 }), 0);
});
