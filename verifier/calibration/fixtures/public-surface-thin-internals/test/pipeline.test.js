import test from "node:test";
import assert from "node:assert/strict";
import { run, runPartial, describe, invert, stageCount } from "../src/pipeline.js";

test("run walks every stage", () => {
  const out = run(1);
  assert.equal(typeof out, "number");
  assert.equal(run(1), run(1));
  assert.notEqual(run(1), 1);
  assert.ok(run(1) > 1000);
  assert.notEqual(run(2), run(1));
});

test("runPartial stops where it is told", () => {
  assert.equal(runPartial(1, 0), 1);
  assert.equal(runPartial(1, 1), 2);
  assert.equal(runPartial(1, 2), 7);
  assert.notEqual(runPartial(1, 2), runPartial(1, 3));
});

test("describe names the pipeline", () => {
  assert.match(describe(), /30 stages/);
  assert.equal(describe(), `pipeline of ${stageCount} stages`);
});

test("invert undoes run", () => {
  assert.ok(Math.abs(invert(runPartial(7, 3), 3) - 7) < 1e-9);
  assert.ok(Math.abs(invert(runPartial(-3, 2), 2) + 3) < 1e-9);
  assert.ok(Math.abs(invert(runPartial(5, 4), 4) - 5) < 1e-9);
});
