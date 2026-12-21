/**
 * The ABI check must catch the class, not just today's instance.
 *
 * A shipped manifest that does not describe the compiled contract is how the MCP
 * tools ended up unable to call functions the contracts had (no submitWork, no
 * reclaimExpiredTask, no refundMember). This test builds a copy of the tree,
 * removes one function from one shipped manifest, and requires the check to fail
 * naming that function - then puts it back and requires the check to pass.
 *
 * It needs compiled artifacts (cd contracts && npx hardhat compile). Without
 * them it reports a skip that says so, rather than passing quietly.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";

const test = (name, fn) =>
  nodeTest(name, async () => {
    await fn();
  });

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const ARTIFACTS = join(ROOT, "contracts", "artifacts", "contracts");
const MANIFEST = JSON.parse(readFileSync(join(ROOT, "contracts", "scripts", "abi-copies.json"), "utf8"));

function buildTree() {
  const root = mkdtempSync(join(tmpdir(), "abi-check-"));
  mkdirSync(join(root, "contracts", "artifacts"), { recursive: true });
  mkdirSync(join(root, "contracts", "scripts"), { recursive: true });
  symlinkSync(ARTIFACTS, join(root, "contracts", "artifacts", "contracts"), "dir");
  cpSync(join(ROOT, "contracts", "scripts", "abi-copies.json"), join(root, "contracts", "scripts", "abi-copies.json"));
  // Only the manifest dirs that hold a copy of the contract under test.
  const entry = MANIFEST.contracts.find((e) => e.copy === "ParallelTaskBatch");
  const contract = entry.copy;
  for (const dir of MANIFEST.copies) {
    const from = join(ROOT, dir, `${contract}.json`);
    if (!existsSync(from)) continue;
    mkdirSync(join(root, dir), { recursive: true });
    cpSync(from, join(root, dir, `${contract}.json`));
  }
  // The generated monitoring module is compared too, so it has to be present.
  mkdirSync(join(root, "monitoring", "scripts"), { recursive: true });
  mkdirSync(join(root, "monitoring", "src"), { recursive: true });
  cpSync(join(ROOT, "monitoring", "scripts", "generate-abis.mjs"), join(root, "monitoring", "scripts", "generate-abis.mjs"));
  cpSync(join(ROOT, "monitoring", "src", "abis.ts"), join(root, "monitoring", "src", "abis.ts"));
  // A manifest for a contract whose artifact is not in the temp tree would fail
  // the run for the wrong reason, so narrow the manifest to what is copied.
  const manifest = JSON.parse(readFileSync(join(root, "contracts", "scripts", "abi-copies.json"), "utf8"));
  manifest.contracts = [entry];
  manifest.generated = [];
  manifest.unavailable = {};
  writeFileSync(join(root, "contracts", "scripts", "abi-copies.json"), JSON.stringify(manifest, null, 2));
  return { root, contract };
}

function runSync(root) {
  try {
    const out = execFileSync(process.execPath, [join(ROOT, "contracts", "scripts", "sync-abis.cjs"), "--root", root], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status, out: `${e.stdout || ""}${e.stderr || ""}` };
  }
}

function runCheck(root) {
  try {
    const out = execFileSync(process.execPath, [join(ROOT, "scripts", "check-abis.mjs"), "--root", root], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status, out: `${e.stdout || ""}${e.stderr || ""}` };
  }
}

test("the check passes on a tree whose manifests match the artifacts", () => {
  if (!existsSync(ARTIFACTS)) {
    console.log("skip: no compiled artifacts (cd contracts && npx hardhat compile)");
    return;
  }
  const { root } = buildTree();
  try {
    const { code, out } = runCheck(root);
    assert.equal(code, 0, `expected the check to pass, got:\n${out}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the check fails and names the function when a shipped manifest loses one", () => {
  if (!existsSync(ARTIFACTS)) {
    console.log("skip: no compiled artifacts (cd contracts && npx hardhat compile)");
    return;
  }
  const { root, contract } = buildTree();
  try {
    const copyPath = join(root, MANIFEST.copies.find((d) => existsSync(join(root, d, `${contract}.json`))), `${contract}.json`);
    const copy = JSON.parse(readFileSync(copyPath, "utf8"));
    copy.abi = copy.abi.filter((e) => e.name !== "reclaimExpiredTask");
    writeFileSync(copyPath, JSON.stringify(copy, null, 2));

    const { code, out } = runCheck(root);
    assert.equal(code, 1, `expected drift to fail the check, got exit ${code}:\n${out}`);
    assert.match(out, /reclaimExpiredTask/, "the failure must name the missing function");
    assert.match(out, /missing from the copy/, "the failure must say what kind of drift it is");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sync repairs a bare-array copy that was emptied", () => {
  if (!existsSync(ARTIFACTS)) {
    console.log("skip: no compiled artifacts (cd contracts && npx hardhat compile)");
    return;
  }
  // Groth16VerifierReputation.json ships as a bare ABI array, not an
  // artifact-shaped object. The writer used to compare next.abi in that case,
  // which is undefined on both sides, so an emptied copy was reported "in sync"
  // and never repaired.
  const root = mkdtempSync(join(tmpdir(), "abi-sync-"));
  try {
    mkdirSync(join(root, "contracts", "artifacts"), { recursive: true });
    mkdirSync(join(root, "contracts", "scripts"), { recursive: true });
    mkdirSync(join(root, "mcp", "src", "abis"), { recursive: true });
    symlinkSync(ARTIFACTS, join(root, "contracts", "artifacts", "contracts"), "dir");
    const manifest = JSON.parse(readFileSync(join(ROOT, "contracts", "scripts", "abi-copies.json"), "utf8"));
    const entry = manifest.contracts.find((e) => e.copy === "Groth16VerifierReputation");
    manifest.contracts = [entry];
    manifest.copies = ["mcp/src/abis"];
    manifest.buildOutput = [];
    manifest.generated = [];
    manifest.unavailable = {};
    writeFileSync(join(root, "contracts", "scripts", "abi-copies.json"), JSON.stringify(manifest, null, 2));
    const copyPath = join(root, "mcp", "src", "abis", `${entry.copy}.json`);
    writeFileSync(copyPath, "[]\n");

    const sync = runSync(root);
    assert.equal(sync.code, 0, `sync should succeed, got:\n${sync.out}`);
    const repaired = JSON.parse(readFileSync(copyPath, "utf8"));
    assert.ok(Array.isArray(repaired) && repaired.length > 0, "sync must restore the bare-array copy");
    const after = runCheck(root);
    assert.equal(after.code, 0, `the repaired copy must pass the check, got:\n${after.out}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
