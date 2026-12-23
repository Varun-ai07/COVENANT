/**
 * Arbiter authority tests — the bonded-arbiter surface as a caller sees it.
 *
 * The contract gained three calls the tools did not expose: postArbiterBond,
 * challengeRuling and resolveAppeal. Without them an MCP client cannot post the
 * bond its arbiter needs to rule at all, and cannot contest a ruling it believes
 * is wrong. These tests pin that the actions exist on the tool and that the
 * reverts they raise come back as sentences rather than raw error text.
 */
import assert from "node:assert/strict";
import { registerArbitrationTools, settlementSchedule } from "../src/tools/corven-arbitration.js";
import { parseContractError } from "../src/lib/formatResponse.js";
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
function captureRegistration() {
    const registered = [];
    const server = {
        registerTool(name, config) {
            registered.push({ name, config });
        },
    };
    registerArbitrationTools(server);
    return registered;
}
test("the arbitration tool exposes post_bond, challenge and resolve_appeal", () => {
    const [tool] = captureRegistration();
    assert.equal(tool?.name, "corven_arbitration");
    const actions = tool.config.inputSchema.action.options;
    for (const action of ["post_bond", "withdraw_bond", "challenge", "resolve_appeal"]) {
        assert.ok(actions.includes(action), `${action} is not a listed action: ${actions.join(", ")}`);
    }
});
test("the tool text says what the bond, the challenge and the appeal do", () => {
    const [tool] = captureRegistration();
    const text = tool.config.description;
    assert.match(text, /post_bond/);
    assert.match(text, /Arbiter only/);
    assert.match(text, /challenge/);
    assert.match(text, /withdraw_bond/);
    assert.match(text, /which disputes hold the rest/);
    assert.match(text, /resolve_appeal/);
    assert.match(text, /Owner only/);
});
test("the settle text no longer promises a payout the moment a ruling exists", () => {
    const [tool] = captureRegistration();
    const settleLine = tool.config.description
        .split("\n")
        .find((line) => line.trimStart().startsWith("settle —"));
    assert.match(settleLine, /RulingDelayNotPassed/);
    assert.match(settleLine, /ChallengePending/);
});
// ── the reverts a user actually hits ────────────────────────────
test("settling inside the ruling window is explained, not surfaced raw", () => {
    const parsed = parseContractError(new Error("reverted with custom error 'RulingDelayNotPassed()'"));
    assert.equal(parsed.success, false);
    assert.match(parsed.error, /waiting period has not passed/);
    assert.match(parsed.fix, /challenge it before the window closes/);
    assert.equal(parsed.retryable, true);
});
test("settling under an open challenge points at the appeal court", () => {
    const parsed = parseContractError(new Error("reverted with custom error 'ChallengePending()'"));
    assert.match(parsed.error, /challenge is open/);
    assert.match(parsed.fix, /resolve_appeal/);
    assert.equal(parsed.retryable, true);
});
test("an unbonded ruling says the arbiter has to post bond first", () => {
    const parsed = parseContractError(new Error("reverted with custom error 'ArbiterNotBonded()'"));
    assert.match(parsed.error, /not bonded enough/);
    assert.match(parsed.fix, /post_bond/);
    assert.equal(parsed.retryable, true);
});
test("a challenge outside the window is final and not retryable", () => {
    const parsed = parseContractError(new Error("reverted with custom error 'ChallengeWindowClosed()'"));
    assert.match(parsed.error, /window to challenge this ruling has closed/);
    assert.equal(parsed.retryable, false);
});
test("a non-party challenge says who may challenge", () => {
    const parsed = parseContractError(new Error("reverted with custom error 'NotParty()'"));
    assert.match(parsed.error, /client or the worker/);
    assert.equal(parsed.retryable, false);
});
test("a zero or short bond says which call wanted more", () => {
    const parsed = parseContractError(new Error("reverted with custom error 'BondTooSmall()'"));
    assert.match(parsed.error, /below what this call requires/);
    assert.match(parsed.fix, /amount/);
});
test("resolving an appeal nobody filed says so", () => {
    const parsed = parseContractError(new Error("reverted with custom error 'NoChallenge()'"));
    assert.match(parsed.error, /no open challenge/);
    assert.equal(parsed.retryable, false);
});
test("the older arbitration reverts still read as sentences", () => {
    const notRuled = parseContractError(new Error("reverted with custom error 'NotRuled()'"));
    assert.match(notRuled.error, /no ruling yet/);
    const alreadyRuled = parseContractError(new Error("reverted with custom error 'AlreadyRuled()'"));
    assert.match(alreadyRuled.error, /already has a ruling/);
    const notArbiter = parseContractError(new Error("reverted with custom error 'NotArbiter()'"));
    assert.match(notArbiter.error, /Only the contract arbiter/);
    const excessive = parseContractError(new Error("reverted with custom error 'ExcessiveBondWithdraw()'"));
    assert.match(excessive.error, /bond money the contract still owes/);
});
test("a withdrawal past the free balance is retryable and names the ceiling", () => {
    const parsed = parseContractError(new Error("reverted with custom error 'ExcessiveBondWithdraw()'"));
    assert.match(parsed.error, /bond money the contract still owes/);
    assert.match(parsed.fix, /Withdraw less|settle/);
    assert.equal(parsed.retryable, true);
});
// ── when settlement becomes callable ───────────────────────────
// An integrating agent that polls get() has to know when settle stops reverting
// without replaying events, so the tool reports the schedule the contract uses.
test("a ruling alone schedules settlement one ruling delay after it was recorded", () => {
    const schedule = settlementSchedule({
        ruling: 1,
        settled: false,
        challengeOpen: false,
        ruledAt: 1_000,
        appealResolved: false,
        appealResolvedAt: 0,
        rulingDelaySeconds: 259_200,
        nowSeconds: 1_100,
    });
    assert.equal(schedule.callableAt, 260_200);
    assert.equal(schedule.callableNow, false);
    assert.equal(schedule.blockedBy, "ruling_delay");
});
test("a resolved appeal restarts the clock from the appeal, not the ruling", () => {
    const schedule = settlementSchedule({
        ruling: 1,
        settled: false,
        challengeOpen: false,
        ruledAt: 1_000,
        appealResolved: true,
        appealResolvedAt: 50_000,
        rulingDelaySeconds: 259_200,
        nowSeconds: 60_000,
    });
    assert.equal(schedule.callableAt, 309_200);
    assert.equal(schedule.blockedBy, "ruling_delay");
});
test("past the delay the dispute is callable now and nothing blocks it", () => {
    const schedule = settlementSchedule({
        ruling: 3,
        settled: false,
        challengeOpen: false,
        ruledAt: 1_000,
        appealResolved: false,
        appealResolvedAt: 0,
        rulingDelaySeconds: 259_200,
        nowSeconds: 260_200,
    });
    assert.equal(schedule.callableNow, true);
    assert.equal(schedule.blockedBy, null);
});
test("an open challenge reports no settle time, because the appeal resets it", () => {
    const schedule = settlementSchedule({
        ruling: 1,
        settled: false,
        challengeOpen: true,
        ruledAt: 1_000,
        appealResolved: false,
        appealResolvedAt: 0,
        rulingDelaySeconds: 259_200,
        nowSeconds: 999_999,
    });
    assert.equal(schedule.callableAt, null);
    assert.equal(schedule.callableNow, false);
    assert.equal(schedule.blockedBy, "challenge_open");
});
test("an unruled dispute and a settled one both report no settle time", () => {
    const base = {
        settled: false,
        challengeOpen: false,
        ruledAt: 0,
        appealResolved: false,
        appealResolvedAt: 0,
        rulingDelaySeconds: 259_200,
        nowSeconds: 5_000,
    };
    assert.equal(settlementSchedule({ ...base, ruling: 0 }).blockedBy, "no_ruling");
    assert.equal(settlementSchedule({ ...base, ruling: 1, settled: true }).blockedBy, "already_settled");
});
test("the get description names the arbiter authority state it reads", () => {
    const [tool] = captureRegistration();
    const getLine = tool.config.description
        .split("\n")
        .find((line) => line.trimStart().startsWith("get —"));
    assert.match(getLine, /when the ruling was recorded/);
    assert.match(getLine, /bond that ruling ties up/);
    assert.match(getLine, /appeal was resolved and when/);
    assert.match(getLine, /when settlement becomes callable/);
});
