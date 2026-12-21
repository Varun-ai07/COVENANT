/**
 * The verifier's own decision about a verdict already on chain.
 *
 * verdictDecision decides whether a fresh score replaces the recorded one. It used
 * to call a record "passing" whenever its score cleared the threshold recorded WITH
 * it, and on an upgraded escrow that threshold can be the old 70. So a 75 recorded
 * at 70 read as passing to the verifier, which then refused to record the 85 that
 * would release the task - the contract refused the 75 and the one system that
 * could fix it declined to try. The record is judged against the pass line now.
 */
import assert from "node:assert/strict";
import { verdictDecision } from "../src/auto-verifier.js";
import { test as nodeTest } from "node:test";

const test = (name, fn) => {
  nodeTest(name, async () => {
    await fn();
  });
};

test("a 75 recorded at 70 is NOT passing: the verifier re-scores", () => {
  assert.equal(verdictDecision(75, 70, 85), "record");
});

test("a 95 recorded at 70 is passing, and is still never lowered", () => {
  assert.equal(verdictDecision(95, 70, 60), "keep-passing");
});

test("a below-bar record is replaced only by a higher score", () => {
  assert.equal(verdictDecision(40, 80, 40), "keep-higher");
  assert.equal(verdictDecision(40, 80, 39), "keep-higher");
  assert.equal(verdictDecision(40, 80, 80), "record");
});

test("an 80 recorded at 80 is passing", () => {
  assert.equal(verdictDecision(80, 80, 90), "keep-passing");
});
