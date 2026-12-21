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
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  for (const location of MANIFEST.locations.filter((l) => l.kind === "committed")) {
    const from = join(ROOT, location.dir, `${contract}.json`);
    if (!existsSync(from)) continue;
    mkdirSync(join(root, location.dir), { recursive: true });
    cpSync(from, join(root, location.dir, `${contract}.json`));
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
  manifest.locations = manifest.locations.filter((l) => l.kind === "committed");
  writeFileSync(join(root, "contracts", "scripts", "abi-copies.json"), JSON.stringify(manifest, null, 2));
  return { root, contract };
}

function runSync(root) {
  const r = spawnSync(process.execPath, [join(ROOT, "contracts", "scripts", "sync-abis.cjs"), "--root", root], {
    encoding: "utf8",
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

function runCheck(root, extraArgs = []) {
  // spawnSync, not execFileSync: the skip notices go to stderr and the assertions
  // are about what a reader sees, not about which stream carried it.
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "check-abis.mjs"), "--root", root, ...extraArgs], {
    encoding: "utf8",
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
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
    const copyPath = join(
      root,
      MANIFEST.locations
        .filter((l) => l.kind === "committed")
        .map((l) => l.dir)
        .find((d) => existsSync(join(root, d, `${contract}.json`))),
      `${contract}.json`
    );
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
    manifest.locations = [{ dir: "mcp/src/abis", kind: "committed" }];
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

/**
 * Build output is gitignored, so a copy in it can be stale or wrong without the
 * tree being wrong. The merge train lost time to a red check that was only a
 * stale dist, so the default run must skip it and say so, and comparing it must
 * be an explicit request that refuses to run against an old build.
 */
function buildTreeWithDist({ distOlderThanSources = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "abi-dist-"));
  const entry = MANIFEST.contracts.find((e) => e.copy === "ParallelTaskBatch");
  mkdirSync(join(root, "contracts", "artifacts"), { recursive: true });
  mkdirSync(join(root, "contracts", "scripts"), { recursive: true });
  mkdirSync(join(root, "mcp", "src", "abis"), { recursive: true });
  mkdirSync(join(root, "mcp", "dist", "abis"), { recursive: true });
  symlinkSync(ARTIFACTS, join(root, "contracts", "artifacts", "contracts"), "dir");
  cpSync(join(ROOT, "mcp", "src", "abis", `${entry.copy}.json`), join(root, "mcp", "src", "abis", `${entry.copy}.json`));

  const manifest = JSON.parse(readFileSync(join(ROOT, "contracts", "scripts", "abi-copies.json"), "utf8"));
  manifest.contracts = [entry];
  manifest.generated = [];
  manifest.unavailable = {};
  manifest.locations = [
    { dir: "mcp/src/abis", kind: "committed" },
    { dir: "mcp/dist/abis", kind: "build-output", builtFrom: "mcp/src/abis", buildCommand: "npm run build" },
  ];
  writeFileSync(join(root, "contracts", "scripts", "abi-copies.json"), JSON.stringify(manifest, null, 2));

  // A dist copy that does not match the artifact: wrong, but not the tree's fault.
  const distPath = join(root, "mcp", "dist", "abis", `${entry.copy}.json`);
  writeFileSync(distPath, JSON.stringify([], null, 2));
  if (distOlderThanSources) {
    const old = new Date(Date.now() - 3600_000);
    utimesSync(distPath, old, old);
  }
  return { root, entry };
}

test("build output is skipped by default, and the output says so", () => {
  if (!existsSync(ARTIFACTS)) {
    console.log("skip: no compiled artifacts (cd contracts && npx hardhat compile)");
    return;
  }
  const { root } = buildTreeWithDist();
  try {
    const { code, out } = runCheck(root);
    assert.equal(code, 0, `a wrong dist copy must not fail the default run, got:\n${out}`);
    assert.match(out, /skipped mcp\/dist\/abis/, "the skip must be named in the output");
    assert.match(out, /build-output location\(s\) skipped/, "the summary must say build output was skipped");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("build output is compared when asked, and a wrong copy fails", () => {
  if (!existsSync(ARTIFACTS)) {
    console.log("skip: no compiled artifacts (cd contracts && npx hardhat compile)");
    return;
  }
  const { root } = buildTreeWithDist();
  try {
    const { code, out } = runCheck(root, ["--include-build-output"]);
    assert.equal(code, 1, `a wrong dist copy must fail when build output is included, got ${code}:\n${out}`);
    assert.match(out, /mcp\/dist\/abis\/ParallelTaskBatch\.json \[build-output\]/, "the failure must name the build-output copy");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("comparing build output refuses when the build is older than its sources", () => {
  if (!existsSync(ARTIFACTS)) {
    console.log("skip: no compiled artifacts (cd contracts && npx hardhat compile)");
    return;
  }
  const { root } = buildTreeWithDist({ distOlderThanSources: true });
  try {
    const { code, out } = runCheck(root, ["--include-build-output"]);
    assert.equal(code, 2, `a stale build must refuse rather than compare, got ${code}:\n${out}`);
    assert.match(out, /older than mcp\/src\/abis/, "the refusal must name what is older than what");
    assert.match(out, /npm run build/, "the refusal must name the command that fixes it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
