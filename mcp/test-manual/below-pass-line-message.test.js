/**
 * The refusal has to be legible to the person whose money is waiting.
 *
 * The escrow refuses a below-pass-line verdict with NoPassingVerdict, which is
 * accurate and useless on its own: the worker is waiting to be paid. The tool has
 * to say what happened and what to do, and it has to say it for the case that
 * actually exists on chain - a 75 recorded when the bar was still 70.
 */
import assert from "node:assert/strict";
import { belowPassLineMessage } from "../src/tools/corven-task.js";
import { test as nodeTest } from "node:test";

const test = (name, fn) => {
  nodeTest(name, async () => {
    await fn();
  });
};

test("a 75 recorded at 70 is named as below the pass line, and the old bar is explained", () => {
  const msg = belowPassLineMessage("31", { score: 75, threshold: 70 });
  assert.match(msg, /verdict of 75\/100/);
  assert.match(msg, /below the pass line of 80/);
  assert.match(msg, /when the escrow's bar was 70/);
  assert.match(msg, /pass line is absolute/);
});

test("it names the way out: a fresh verdict, not a client override", () => {
  const msg = belowPassLineMessage("31", { score: 75, threshold: 70 });
  assert.match(msg, /fresh verdict from the verifier/);
  assert.match(msg, /re-score the deliverable/);
  assert.match(msg, /replaces this one on chain/);
});

test("a verdict recorded against the pass line itself does not get the old-bar sentence", () => {
  const msg = belowPassLineMessage("7", { score: 60, threshold: 80 });
  assert.doesNotMatch(msg, /when the escrow's bar was/);
  assert.match(msg, /below the pass line of 80/);
});
