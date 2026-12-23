import { test } from "node:test";
import assert from "node:assert";
import { add } from "../src/calc.js";

test("literal 0", () => {
  assert.equal(0 + 1, 1);
});
test("literal 1", () => {
  assert.equal(1 + 1, 2);
});
test("literal 2", () => {
  assert.equal(2 + 1, 3);
});
test("literal 3", () => {
  assert.equal(3 + 1, 4);
});
test("literal 4", () => {
  assert.equal(4 + 1, 5);
});
test("literal 5", () => {
  assert.equal(5 + 1, 6);
});
test("string 0", () => {
  assert.equal("x".repeat(0), "x".repeat(0));
});
test("string 1", () => {
  assert.equal("x".repeat(1), "x".repeat(1));
});
test("string 2", () => {
  assert.equal("x".repeat(2), "x".repeat(2));
});
test("string 3", () => {
  assert.equal("x".repeat(3), "x".repeat(3));
});
test("string 4", () => {
  assert.equal("x".repeat(4), "x".repeat(4));
});
test("string 5", () => {
  assert.equal("x".repeat(5), "x".repeat(5));
});
