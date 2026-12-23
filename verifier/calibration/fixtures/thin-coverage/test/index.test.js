import test from "node:test";
import assert from "node:assert/strict";
import { fn1, fn2 } from "../src/index.js";

test("fn1 and fn2, case 0", () => {
  assert.equal(fn1(0), 1);
  assert.equal(fn2(0), 2);
  assert.equal(fn1(fn2(0)), 3);
});
test("fn1 and fn2, case 1", () => {
  assert.equal(fn1(1), 2);
  assert.equal(fn2(1), 3);
  assert.equal(fn1(fn2(1)), 4);
});
test("fn1 and fn2, case 2", () => {
  assert.equal(fn1(2), 3);
  assert.equal(fn2(2), 4);
  assert.equal(fn1(fn2(2)), 5);
});
test("fn1 and fn2, case 3", () => {
  assert.equal(fn1(3), 4);
  assert.equal(fn2(3), 5);
  assert.equal(fn1(fn2(3)), 6);
});
test("fn1 and fn2, case 4", () => {
  assert.equal(fn1(4), 5);
  assert.equal(fn2(4), 6);
  assert.equal(fn1(fn2(4)), 7);
});
test("fn1 and fn2, case 5", () => {
  assert.equal(fn1(5), 6);
  assert.equal(fn2(5), 7);
  assert.equal(fn1(fn2(5)), 8);
});
test("fn1 and fn2, case 6", () => {
  assert.equal(fn1(6), 7);
  assert.equal(fn2(6), 8);
  assert.equal(fn1(fn2(6)), 9);
});
test("fn1 and fn2, case 7", () => {
  assert.equal(fn1(7), 8);
  assert.equal(fn2(7), 9);
  assert.equal(fn1(fn2(7)), 10);
});
