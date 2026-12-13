import { test } from "node:test";
import assert from "node:assert";
import { ANSWER, NAME } from "../src/constants.js";

test("answer", () => {
  assert.equal(ANSWER, 42);
});
test("name", () => {
  assert.equal(NAME, "covenant");
});
test("types", () => {
  assert.equal(typeof ANSWER, "number");
});
