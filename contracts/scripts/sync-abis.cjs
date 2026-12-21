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

const ROOT = path.join(__dirname, "..", "..");
// One manifest, shared with scripts/check-abis.mjs, so the writer and the checker
// can never disagree about which copies exist.
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, "abi-copies.json"), "utf8"));
const ARTIFACT_ROOT = path.join(ROOT, MANIFEST.artifactRoot);

const TARGETS = [...MANIFEST.copies, ...MANIFEST.buildOutput];

let updated = 0;
let unchanged = 0;
let skipped = 0;

for (const dir of TARGETS) {
  const targetDir = path.join(ROOT, dir);
  if (!fs.existsSync(targetDir)) {
    console.log(`skip (missing dir): ${dir}`);
    skipped++;
    continue;
  }
  for (const [name, artifactRel] of Object.entries(MANIFEST.contracts)) {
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
    const next = {
      ...existing,
      contractName: artifact.contractName,
      sourceName: artifact.sourceName,
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      deployedBytecode: artifact.deployedBytecode,
    };
    if (JSON.stringify(existing.abi) !== JSON.stringify(next.abi)) {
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
