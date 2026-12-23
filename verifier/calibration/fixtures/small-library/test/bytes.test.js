import test from "node:test";
import assert from "node:assert/strict";
import { scaleOf, toUnit, format, parse, isBytes } from "../src/bytes.js";

test("scaleOf counts the units a value spans", () => {
  assert.equal(scaleOf(0), 0);
  assert.equal(scaleOf(1023), 0);
  assert.equal(scaleOf(1024), 1);
  assert.equal(scaleOf(5 * 1024 * 1024), 2);
});

test("toUnit converts into a named unit", () => {
  assert.equal(toUnit(1024, "B"), 1024);
  assert.equal(toUnit(1024, "KiB"), 1);
  assert.equal(toUnit(1024 * 1024, "MiB"), 1);
  assert.throws(() => toUnit(1, "parsec"), RangeError);
});

test("format renders a rounded size", () => {
  assert.equal(format(0), "0 B");
  assert.equal(format(1536), "1.5 KiB");
  assert.equal(format(1024 * 1024), "1 MiB");
});

test("parse reads a size back", () => {
  assert.equal(parse("1 KiB"), 1024);
  assert.equal(parse("1.5 KiB"), 1536);
  assert.equal(parse("2 MiB"), 2 * 1024 * 1024);
  assert.throws(() => parse("banana"), TypeError);
});

test("isBytes is the predicate parse relies on", () => {
  assert.equal(isBytes("1 KiB"), true);
  assert.equal(isBytes("1KiB"), true);
  assert.equal(isBytes("banana"), false);
  assert.equal(isBytes(""), false);
});

test("format and parse round-trip", () => {
  assert.equal(parse(format(2048)), 2048);
  assert.equal(parse(format(3 * 1024 * 1024)), 3 * 1024 * 1024);
});
