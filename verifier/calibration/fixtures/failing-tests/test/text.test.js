import test from "node:test";
import assert from "node:assert/strict";
import { slugify, titleCase, truncate, wordCount, normalizeWhitespace } from "../src/text.js";

test("slugify", () => {
  assert.equal(slugify("Hello, World!"), "hello-world");
  assert.equal(slugify("  spaces  and---dashes "), "spaces-and-dashes");
});

test("titleCase", () => {
  assert.equal(titleCase("the quick brown fox"), "The Quick Brown Fox");
  assert.equal(titleCase("COVENANT protocol"), "Covenant Protocol");
});

test("truncate and count", () => {
  assert.equal(truncate("abcdef", 4), "abc…");
  assert.equal(truncate("abc", 10), "abc");
  assert.equal(wordCount("one two  three"), 3);
  assert.equal(normalizeWhitespace("  a   b  "), "a b");
});
