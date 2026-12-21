import test from "node:test";
import assert from "node:assert/strict";
import { sum, variance, stdev, quantile, histogram } from "../src/stats.js";

test("sum and variance over known lists", () => {
  assert.equal(sum([1, 2, 3]), 6);
  assert.equal(sum([]), 0);
  assert.equal(variance([2, 4, 4, 4, 5, 5, 7, 9]), 4.571428571428571);
  assert.equal(stdev([2, 4, 4, 4, 5, 5, 7, 9]), Math.sqrt(4.571428571428571));
  assert.throws(() => variance([1]), RangeError);
});

test("quantiles interpolate between neighbours", () => {
  assert.equal(quantile([1, 2, 3, 4, 5], 0), 1);
  assert.equal(quantile([1, 2, 3, 4, 5], 1), 5);
  assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.throws(() => quantile([], 0.5), RangeError);
  assert.throws(() => quantile([1], 2), RangeError);
});

test("histogram counts every value exactly once", () => {
  const counts = histogram([1, 2, 2, 3, 10], 3);
  assert.equal(counts.length, 3);
  assert.equal(sum(counts), 5);
  assert.equal(histogram([5, 5, 5], 2).reduce((a, b) => a + b, 0), 3);
  assert.throws(() => histogram([], 2), RangeError);
  assert.throws(() => histogram([1], 0), RangeError);
});
