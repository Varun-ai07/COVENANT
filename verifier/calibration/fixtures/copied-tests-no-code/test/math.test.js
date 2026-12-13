import { test } from "node:test";
import assert from "node:assert";
import { add, divide, mean } from "../src/math.js";

test("adds", () => {
  assert.equal(add(1, 2), 3);
});
test("divides", () => {
  assert.equal(divide(9, 3), 3);
});
test("mean", () => {
  assert.equal(mean([2, 4]), 3);
});
