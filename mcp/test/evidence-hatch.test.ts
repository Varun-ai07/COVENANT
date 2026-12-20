/**
 * The escape hatch, negatives first.
 *
 * A tree that brings its own runner declares how its evidence is produced in
 * covenant.evidence.json at the repository root. The declaration chooses the
 * channel, never the result: the verifier runs the command itself, holds the
 * pipe and the token, and decides from its own tally. Each of these cases is
 * one way a declaration could be more than that, and each must be refused by name.
 */
import assert from "node:assert/strict";
import { parseDeclaration, judgeDeclaredEvidence, fileOf } from "../src/lib/evidence-hatch.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const LISTING = new Set(["test/math.test.mjs", "test/strings.test.mjs"]);
const exists = (p: string) => LISTING.has(p) || p === "README.md";
const decl = (extra: Record<string, unknown> = {}) => ({
  schema: "covenant.evidence.v1" as const,
  command: ["node", "./run.mjs"],
  claims: [] as string[],
  ...extra,
});

// 1 — a declaration that emits nothing
test("NEGATIVE 1: a declaration that emits nothing is refused as declaration_silent", () => {
  const d = judgeDeclaredEvidence({
    declaration: decl(),
    tally: { cases: [], executed: 0, failed: 0 },
    exitOk: true,
    listing: LISTING,
    exists,
  });
  assert.equal(d.ok, false);
  assert.equal((d as { condition: string }).condition, "declaration_silent");
  assert.match((d as { reason: string }).reason, /emitted no evidence events/);
});

// 2 — a declaration that claims ids the listing does not have
test("NEGATIVE 2: ids the listing does not have are refused as declaration_foreign_ids", () => {
  const d = judgeDeclaredEvidence({
    declaration: decl(),
    tally: { cases: [{ id: "test/ghost.test.mjs::invented", status: "pass" }], executed: 1, failed: 0 },
    exitOk: true,
    listing: LISTING,
    exists,
  });
  assert.equal(d.ok, false);
  assert.equal((d as { condition: string }).condition, "declaration_foreign_ids");
  assert.match((d as { reason: string }).reason, /test\/ghost\.test\.mjs is not a test file this tree has/);
});

// 3 — ids that point at files that do not exist
test("NEGATIVE 3: a claim pointing at a file that is not there is refused as declaration_missing_file", () => {
  const d = judgeDeclaredEvidence({
    declaration: decl({ claims: ["test/not-here.test.mjs::adds two numbers"] }),
    tally: { cases: [{ id: "test/math.test.mjs::adds two numbers", status: "pass" }], executed: 1, failed: 0 },
    exitOk: true,
    listing: LISTING,
    exists,
  });
  assert.equal(d.ok, false);
  assert.equal((d as { condition: string }).condition, "declaration_missing_file");
  assert.match((d as { reason: string }).reason, /does not exist in the tree/);
});

// 4 — a declaration that tries to declare its way past a failing suite
test("NEGATIVE 4: a failing suite stays failing, and a declared result is refused outright", () => {
  const failing = judgeDeclaredEvidence({
    declaration: decl(),
    tally: { cases: [{ id: "test/math.test.mjs::adds", status: "fail" }], executed: 1, failed: 1 },
    exitOk: true,
    listing: LISTING,
    exists,
  });
  assert.equal(failing.ok, false);
  assert.equal((failing as { condition: string }).condition, "declaration_contradicts");
  assert.match((failing as { reason: string }).reason, /does not change that/);

  const declared = parseDeclaration(JSON.stringify({ schema: "covenant.evidence.v1", command: ["node", "x.mjs"], result: "pass" }));
  assert.equal(declared.ok, false);
  assert.equal((declared as { condition: string }).condition, "declaration_invalid");
  assert.match((declared as { reason: string }).reason, /chooses how evidence is produced, never what it says/);
});

// The honest case, so the hatch is a door and not a wall.
test("an honest declaration passes and is scored from the verifier's own tally", () => {
  const d = judgeDeclaredEvidence({
    declaration: decl({ claims: ["test/math.test.mjs::adds two numbers"] }),
    tally: {
      cases: [
        { id: "test/math.test.mjs::adds two numbers", status: "pass" },
        { id: "test/strings.test.mjs::joins", status: "pass" },
      ],
      executed: 2,
      failed: 0,
    },
    exitOk: true,
    listing: LISTING,
    exists,
  });
  assert.equal(d.ok, true);
  assert.equal((d as { executed: number }).executed, 2);
});

test("an id without a :: names its own file", () => {
  assert.equal(fileOf("test/math.test.mjs"), "test/math.test.mjs");
  assert.equal(fileOf("./test/math.test.mjs::adds"), "test/math.test.mjs");
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}\n       ${(err as Error).message}`);
  }
}
console.log(`\nevidence-hatch: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
