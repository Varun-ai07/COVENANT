/**
 * The attested path is the scope that gets scored, not just the hash anchor.
 *
 * `git rev-parse <commit>:<path>` proves which tree the worker attested, and the
 * score used to come from the whole checkout. That made the attestation bind one
 * thing and the verifier judge another: a planted fixture in a sibling directory
 * sank a clean subtree, and a clean subtree could not vouch for a bad sibling.
 *
 * These tests build a real repository with a clean subtree and a poisoned
 * sibling, and check that what gets materialised for scoring is the subtree.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materialiseSubtree, subtreeSpec } from "../src/auto-verifier.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

function makeRepo(): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), "covenant-subtree-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();
  git("init", "--quiet");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("config", "commit.gpgsign", "false");

  mkdirSync(join(dir, "clean"), { recursive: true });
  writeFileSync(join(dir, "clean", "index.js"), "module.exports = 1;\n");
  writeFileSync(join(dir, "clean", "README.md"), "# clean\n");

  // A sibling that would fail gates if it were scored: no manifest, and a large
  // generated file the scorers would flag.
  mkdirSync(join(dir, "poison"), { recursive: true });
  writeFileSync(join(dir, "poison", "dump.js"), "module.exports = null;\n");
  writeFileSync(join(dir, "poison", "blob.bin"), "x".repeat(5000));

  git("add", "-A");
  git("commit", "--quiet", "-m", "clean subtree, poisoned sibling");
  return { dir, commit: git("rev-parse", "HEAD") };
}

test("an empty or root path means the whole tree, which is the old behaviour", () => {
  assert.equal(subtreeSpec("abc", ""), null);
  assert.equal(subtreeSpec("abc", undefined), null);
  assert.equal(subtreeSpec("abc", "/"), null);
});

test("a path that is not inside the repository is refused", () => {
  assert.throws(() => subtreeSpec("abc", "../etc"), /not a path inside the repository/);
  assert.throws(() => subtreeSpec("abc", "/etc/passwd"), /not a path inside the repository/);
});

test("a normal path becomes the commit:path tree git can materialise", () => {
  assert.equal(subtreeSpec("abc123", "packages/core"), "abc123:packages/core");
});

test("only the attested subtree is materialised for scoring", async () => {
  const { dir, commit } = makeRepo();
  const dest = mkdtempSync(join(tmpdir(), "covenant-scope-"));
  try {
    const spec = subtreeSpec(commit, "clean")!;
    await materialiseSubtree(dir, spec, dest);

    const entries = readdirSync(dest).sort();
    assert.deepEqual(entries, ["README.md", "index.js"], `scored directory holds ${entries.join(", ")}`);
    assert.ok(!entries.includes("poison"), "the poisoned sibling must not reach the scorer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("a path that is not in the commit refuses rather than scoring the whole checkout", async () => {
  const { dir, commit } = makeRepo();
  const dest = mkdtempSync(join(tmpdir(), "covenant-missing-"));
  try {
    const spec = subtreeSpec(commit, "does-not-exist")!;
    await assert.rejects(() => materialiseSubtree(dir, spec, dest), /could not be produced/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}\n      ${(err as Error).message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} checks passed`);
process.exit(failed > 0 ? 1 : 0);
