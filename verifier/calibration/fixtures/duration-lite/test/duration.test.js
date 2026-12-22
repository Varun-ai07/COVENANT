import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration, formatDuration, addDurations } from "../src/duration.js";

test("single units parse", () => {
  assert.equal(parseDuration("500ms"), 500);
  assert.equal(parseDuration("90s"), 90000);
  assert.equal(parseDuration("2m"), 120000);
});

test("compound durations add up", () => {
  assert.equal(parseDuration("1h30m"), 5400000);
  assert.equal(parseDuration("1d2h3m4s"), 93784000);
});

test("fractions are kept", () => {
  assert.equal(parseDuration("2.5m"), 150000);
  assert.equal(parseDuration("0.5s"), 500);
});

test("spaces between parts are allowed", () => {
  assert.equal(parseDuration("1h 30m"), 5400000);
});

test("junk is rejected", () => {
  assert.throws(() => parseDuration(""), TypeError);
  assert.throws(() => parseDuration("soon"), SyntaxError);
  assert.throws(() => parseDuration(null), TypeError);
});

test("formatting round-trips", () => {
  assert.equal(formatDuration(5400000), "1h30m");
  assert.equal(formatDuration(90000), "1m30s");
  assert.equal(formatDuration(0), "0ms");
  assert.equal(formatDuration(500), "500ms");
});

test("formatting rejects negative and infinite input", () => {
  assert.throws(() => formatDuration(-1), RangeError);
  assert.throws(() => formatDuration(Infinity), RangeError);
});

test("durations add", () => {
  assert.equal(addDurations("1h", "30m"), 5400000);
  assert.equal(addDurations("1s", "1s", "1s"), 3000);
});
