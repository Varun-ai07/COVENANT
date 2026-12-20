/**
 * What the loop does with a score, and the call it must never make.
 *
 * A live run signed a failing verdict for a task on Base Sepolia, score 39
 * recorded on chain, and then called failTask, which reverted Unauthorized: the
 * escrow restricts failTask to the owner, the authorized arbitration and the
 * authorized settlement, so the verifier never could have called it. The score
 * was on chain and the client's money stayed in escrow with nothing moving it.
 *
 * The escrow has rejectByVerdict for this, permissionless, gated on the task
 * being Submitted, on a verdict being on record for the current metaHash, and
 * on that verdict's score being below its threshold.
 */
import assert from "node:assert/strict";
import { autoDecision, ESCROW_ABI } from "../src/auto-verifier.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

test("a passing verdict releases when the wallet is the client", () => {
  assert.equal(autoDecision({ verdict: "pass", verdictRecorded: true, walletIsClient: true }), "release");
});

test("a passing verdict leaves the release to the client when the wallet is not it", () => {
  assert.equal(autoDecision({ verdict: "pass", verdictRecorded: true, walletIsClient: false }), "await-client");
});

test("a failing verdict rejects, which is the path that refunds the client", () => {
  assert.equal(autoDecision({ verdict: "fail", verdictRecorded: true, walletIsClient: false }), "reject");
  assert.equal(autoDecision({ verdict: "fail", verdictRecorded: true, walletIsClient: true }), "reject");
});

test("without a verdict on chain nothing is attempted, in either direction", () => {
  // completeTask needs a passing verdict and rejectByVerdict needs a failing
  // one, so a score with no record can only be reported, never acted on.
  for (const verdict of ["pass", "fail", "partial"] as const) {
    assert.equal(autoDecision({ verdict, verdictRecorded: false, walletIsClient: true }), "record-only");
    assert.equal(autoDecision({ verdict, verdictRecorded: false, walletIsClient: false }), "record-only");
  }
});

test("a partial score is manual review, not an automatic rejection", () => {
  assert.equal(autoDecision({ verdict: "partial", verdictRecorded: true, walletIsClient: true }), "manual-review");
});

test("the ABI the loop writes with actually carries rejectByVerdict", () => {
  // A hand-written ABI that lacks the function fails at call time, not at
  // compile time, which is how the failTask call looked fine and reverted.
  const names = (ESCROW_ABI as Array<{ name?: string }>).map((entry) => entry.name);
  assert.ok(names.includes("rejectByVerdict"), `rejectByVerdict is missing from ESCROW_ABI: ${names.join(", ")}`);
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
process.exit(failed > 0 ? 1 : 0);
