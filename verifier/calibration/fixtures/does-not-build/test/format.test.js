import { test } from "node:test";
import assert from "node:assert";
import { money } from "../src/format.js";

test("formats money", () => {
  assert.equal(money(1.5), "$1.50");
});
test("formats zero", () => {
  assert.equal(money(0), "$0.00");
});
test("formats large", () => {
  assert.equal(money(1234.5), "$1234.50");
});
