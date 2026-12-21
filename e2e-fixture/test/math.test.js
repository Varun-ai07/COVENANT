import test from "node:test";
import assert from "node:assert/strict";
import { add, mul, clamp, mean, median } from "../src/math.js";

test("add and multiply integers and floats", () => {
  assert.equal(add(2, 3), 5);
  assert.equal(add(-1, 1), 0);
  assert.equal(mul(3, 4), 12);
  assert.equal(mul(-2, 5), -10);
});

test("clamp keeps values inside the range", () => {
  assert.equal(clamp(5, 0, 10), 5);
  assert.equal(clamp(-5, 0, 10), 0);
  assert.equal(clamp(50, 0, 10), 10);
  assert.throws(() => clamp(1, 10, 0), RangeError);
});

test("mean and median agree on a symmetric list", () => {
  assert.equal(mean([1, 2, 3, 4]), 2.5);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([3, 1, 2]), 2);
  assert.throws(() => mean([]), RangeError);
  assert.throws(() => median([]), RangeError);
});
