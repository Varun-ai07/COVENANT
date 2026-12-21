import test from "node:test";
import assert from "node:assert/strict";
import { slugify, truncate, wordCount } from "../src/text.js";

test("slugify normalises punctuation and case", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
  assert.equal(slugify("  spaced  out  "), "spaced-out");
  assert.equal(slugify("--already--"), "already");
});

test("truncate keeps short strings and shortens long ones", () => {
  assert.equal(truncate("short", 10), "short");
  assert.equal(truncate("a much longer string", 8), "a much \u2026");
  assert.throws(() => truncate("x", 0), RangeError);
});

test("wordCount counts words and ignores padding", () => {
  assert.equal(wordCount(""), 0);
  assert.equal(wordCount("   "), 0);
  assert.equal(wordCount("one two three"), 3);
  assert.equal(wordCount("  padded   words  "), 2);
});
