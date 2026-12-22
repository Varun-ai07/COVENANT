import { test } from "node:test";
import assert from "node:assert/strict";
import {
  identityText,
  identityNumber,
  identityFlag,
  identityList,
  identityRecord,
  identityBytes,
  identityTime,
} from "../src/identity.js";

test("text passes through", () => {
  assert.equal(identityText("a"), "a");
  assert.equal(identityText(""), "");
});
test("numbers pass through", () => {
  assert.equal(identityNumber(1), 1);
  assert.equal(identityNumber(-2.5), -2.5);
});
test("flags pass through", () => {
  assert.equal(identityFlag(true), true);
  assert.equal(identityFlag(false), false);
});
test("lists pass through", () => {
  assert.deepEqual(identityList([1, 2]), [1, 2]);
  assert.deepEqual(identityList([]), []);
});
test("records pass through", () => {
  const r = { a: 1 };
  assert.equal(identityRecord(r), r);
  assert.deepEqual(identityRecord({}), {});
});
test("bytes pass through", () => {
  const b = new Uint8Array([1]);
  assert.equal(identityBytes(b), b);
});
test("times pass through", () => {
  const d = new Date(0);
  assert.equal(identityTime(d), d);
});
