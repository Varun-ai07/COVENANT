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
import { registerArbitrationTools } from "../src/tools/corven-arbitration.js";
import { parseContractError } from "../src/lib/formatResponse.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

// A server stub that records what the tool registers, so the surface can be
// asserted without a transport.
type Registered = { name: string; config: { description: string; inputSchema: { action: { options: string[] } } } };
function captureRegistration(): Registered[] {
  const registered: Registered[] = [];
  const server = {
    registerTool(name: string, config: Registered["config"]) {
      registered.push({ name, config });
    },
  };
  registerArbitrationTools(server as never);
  return registered;
}

test("the arbitration tool exposes post_bond, challenge and resolve_appeal", () => {
  const [tool] = captureRegistration();
  assert.equal(tool?.name, "corven_arbitration");
  const actions = tool!.config.inputSchema.action.options;
  for (const action of ["post_bond", "withdraw_bond", "challenge", "resolve_appeal"]) {
    assert.ok(actions.includes(action), `${action} is not a listed action: ${actions.join(", ")}`);
  }
});

test("the tool text says what the bond, the challenge and the appeal do", () => {
  const [tool] = captureRegistration();
  const text = tool!.config.description;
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
  const settleLine = tool!.config.description
    .split("\n")
    .find((line) => line.trimStart().startsWith("settle —"))!;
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

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}\n      ${(err as Error).message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} checks passed`);
if (failed > 0) process.exit(1);
process.exit(failed > 0 ? 1 : 0);
