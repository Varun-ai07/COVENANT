import { test } from "node:test";
import assert from "node:assert/strict";
import { identity } from "../src/identity.js";

test("returns its input", () => {
  assert.equal(identity(5), 5);
  assert.equal(identity("x"), "x");
  assert.equal(identity(null), null);
  assert.equal(identity(0), 0);
});
test("returns objects unchanged", () => {
  const o = { a: 1 };
  assert.equal(identity(o), o);
  assert.equal(identity(true), true);
  assert.equal(identity(-1), -1);
  assert.equal(identity(3.5), 3.5);
});
test("returns arrays unchanged", () => {
  assert.deepEqual(identity([1, 2]), [1, 2]);
  assert.deepEqual(identity([]), []);
  assert.deepEqual(identity([0]), [0]);
  assert.equal(identity(""), "");
});
