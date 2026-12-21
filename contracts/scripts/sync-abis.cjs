#!/usr/bin/env node
/**
 * Copy freshly compiled artifacts into every package that ships an ABI copy.
 *
 * A copy that lags the contract is a client that cannot describe the chain it
 * talks to. The extension copies did exactly that: ParallelTaskBatch.json had no
 * reclaimExpiredTask, taskReclaimed, claimable or withdraw, MultiTokenEscrow.json
 * had no submitWork, and AgentCollective.json had no refundMember, so the MCP
 * tools could not call functions the contracts had. The copies are regenerated
 * from the artifacts, never edited by hand:
 *
 *   cd contracts && npx hardhat compile
 *   node scripts/sync-abis.cjs
 *
 * `scripts/check-abis.mjs` fails the build when a copy drifts again.
 */
const fs = require("fs");
const path = require("path");

// --root lets a test run the writer against a copy of the tree.
const rootFlag = process.argv.indexOf("--root");
const ROOT = rootFlag > -1 ? path.resolve(process.argv[rootFlag + 1]) : path.join(__dirname, "..", "..");
// One manifest, shared with scripts/check-abis.mjs, so the writer and the checker
// can never disagree about which copies exist.
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, "abi-copies.json"), "utf8"));
const ARTIFACT_ROOT = path.join(ROOT, MANIFEST.artifactRoot);

const includeBuildOutput = process.argv.includes("--include-build-output");
// Build output is gitignored, so it is only worth rewriting when a build has just
// run; by default the writer touches only what is committed.
const TARGETS = MANIFEST.locations.filter((l) => l.kind === "committed" || includeBuildOutput);

let updated = 0;
let unchanged = 0;
let skipped = 0;

for (const location of TARGETS) {
  const dir = location.dir;
  const targetDir = path.join(ROOT, dir);
  if (!fs.existsSync(targetDir)) {
    console.log(`skip (missing dir): ${dir} [${location.kind}]`);
    skipped++;
    continue;
  }
  for (const entry of MANIFEST.contracts) {
    const { artifact: artifactRel, copy: name } = entry;
    const destPath = path.join(targetDir, `${name}.json`);
    if (!fs.existsSync(destPath)) {
      // Adding a new ABI file to a package is a packaging decision, not
      // something a sync script should make.
      skipped++;
      continue;
    }
    const artifactPath = path.join(ARTIFACT_ROOT, artifactRel);
    if (!fs.existsSync(artifactPath)) {
      console.error(`missing artifact: ${artifactRel} (run: npx hardhat compile)`);
      process.exitCode = 1;
      continue;
    }
    const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
    const existing = JSON.parse(fs.readFileSync(destPath, "utf8"));
    // Some copies are a bare ABI array rather than an artifact-shaped object;
    // keep whichever shape the package already ships. Compare the ABI itself in
    // both cases: comparing next.abi when next is an array compares undefined
    // with undefined, which called a wrong copy "in sync".
    const isArray = Array.isArray(existing);
    const existingAbi = isArray ? existing : existing.abi;
    const next = isArray
      ? artifact.abi
      : {
          ...existing,
          contractName: artifact.contractName,
          sourceName: artifact.sourceName,
          abi: artifact.abi,
          bytecode: artifact.bytecode,
          deployedBytecode: artifact.deployedBytecode,
        };
    if (JSON.stringify(existingAbi) !== JSON.stringify(artifact.abi)) {
      fs.writeFileSync(destPath, JSON.stringify(next, null, 2) + "\n");
      console.log(`updated: ${dir}/${name}.json`);
      updated++;
    } else {
      unchanged++;
    }
  }
}

for (const [contract, why] of Object.entries(MANIFEST.unavailable || {})) {
  console.log(`cannot sync ${contract}: ${why}`);
}

console.log(`\n${updated} ABI file(s) updated, ${unchanged} already in sync, ${skipped} skipped.`);
