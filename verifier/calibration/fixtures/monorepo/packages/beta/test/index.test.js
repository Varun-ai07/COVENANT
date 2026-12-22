import test from "node:test";
import assert from "node:assert/strict";
import { fn1, fn2, fn3 } from "../src/index.js";
test("works", () => { assert.equal(fn1(1), 2); assert.equal(fn2(1), 3); assert.equal(fn3(1), 4); assert.equal(fn1(0), 1); });
test("more", () => { assert.equal(fn1(2), 3); assert.equal(fn2(2), 4); assert.equal(fn3(2), 5); assert.ok(fn1(5) === 6); });