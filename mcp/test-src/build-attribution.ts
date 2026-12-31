/**
 * The build gate's attribution, both directions.
 *
 * A 127 on a command the PLAN supplied is this host's condition; a 127 on a command the
 * TREE's own script named, on a tree that declares nothing to install, is the tree's
 * failure. The corpus can witness only the second - the first would need a host that
 * lacks a tool the plan itself requires, which the plan-time toolchain check refuses
 * before any build runs - so the positive direction is witnessed here and the row proves
 * only that nothing else moved.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { declaresDependencies, planSuppliedCommand, scoreRepository } from "../src/lib/verify.js";

const tree = (files: Record<string, string>): string => {
  const dir = mkdtempSync(join(tmpdir(), "covenant-attribution-"));
  for (const [rel, body] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  }
  return dir;
};

test("a plan-supplied command is the verifier's condition and a tree-supplied one is not", () => {
  assert.equal(planSuppliedCommand("npm", "npm"), true);
  // Provenance firing on its own: the plan's command carries arguments, so only the first
  // word can match the tool name.
  assert.equal(planSuppliedCommand("npm run build", "npm"), true);
  assert.equal(planSuppliedCommand("cargo test --offline", "cargo"), true);
  assert.equal(planSuppliedCommand("npm run build", "make"), true);
  assert.equal(planSuppliedCommand(null, "/usr/bin/node"), true);
  assert.equal(planSuppliedCommand("npm", "missing-binary-xyz"), false);
  assert.equal(planSuppliedCommand(null, "left-pad-build"), false);
});

test("a tree that declares nothing is not a tree that was not installed", () => {
  const bare = tree({ "package.json": JSON.stringify({ name: "bare", scripts: { build: "missing-binary-xyz" } }) });
  assert.equal(declaresDependencies(bare, ["package.json"]), null);

  const declared = tree({ "package.json": JSON.stringify({ name: "d", dependencies: { "left-pad": "^1.3.0" } }) });
  assert.equal(declaresDependencies(declared, ["package.json"]), "package.json");

  const empty = tree({ "package.json": JSON.stringify({ name: "e", dependencies: {} }) });
  assert.equal(declaresDependencies(empty, ["package.json"]), null);
});

test("a missing command on a tree with nothing to install is a build failure, not a refusal", async () => {
  const dir = tree({
    "package.json": JSON.stringify({ name: "bare", scripts: { build: "missing-binary-xyz --version", test: "node --test" } }),
    "index.js": "module.exports = { add: (a, b) => a + b };\n",
    "test/index.test.js":
      'const { test } = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../index.js");\ntest("add", () => {\n  assert.equal(add(1, 2), 3);\n});\n',
  });
  const result = await scoreRepository(dir, { repoUrl: "case:attribution-bare", install: false });
  const failed = (result.gates ?? []).filter((g) => !g.passed).map((g) => g.id);
  const codes = [result.refusalCode, ...(result.refusals ?? []).map((r) => r.code)].filter(Boolean);
  assert.equal(result.band, "fail", `expected a fail about the tree, got ${result.band}`);
  assert.ok(failed.includes("build"), `expected the build gate to fail, got [${failed.join(",")}]`);
  assert.ok(!codes.includes("dependencies_unavailable"), `the run excused a tree that declares nothing: [${codes.join(",")}]`);
});
