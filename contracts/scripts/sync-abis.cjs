#!/usr/bin/env node
/**
 * Copy freshly compiled V5 artifacts into every package that ships an ABI copy.
 *
 * fix/thesis changed the CovenantEscrow ABI (submitVerdict, settleDisputedTask,
 * getVerdict, hasPassingVerdict, verdictNonce, verifier, verificationThreshold,
 * the VerdictSubmitted / TaskSettled / ReputationUpdateSkipped events), the
 * CovenantIdentity ABI (applyReputationDelta, reputationOf, reputationAuthority,
 * setReputationAuthority, ReputationUpdated) and the CovenantArbitration ABI
 * (settleDispute semantics, voidDispute, submitRuling's splitBps widening,
 * DisputeStakesReleased / DisputeVoided). Those copies drift silently, so run this
 * after `npx hardhat compile` and before publishing anything:
 *
 *   cd contracts && npx hardhat compile
 *   node scripts/sync-abis.cjs
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const ARTIFACTS = path.join(__dirname, "..", "artifacts", "contracts", "v5", "core");

// One manifest, shared with scripts/check-abis.mjs, so the writer and the checker
// can never disagree about which copies exist.
const MANIFEST = JSON.parse(fs.readFileSync(path.join(__dirname, "abi-copies.json"), "utf8"));
const CONTRACTS = MANIFEST.contracts;

const TARGETS = [
  ...MANIFEST.copies.map((dir) => ({ dir, contracts: CONTRACTS })),
  // Build output is gitignored but stale copies here still ship inside the
  // published tarball, so refresh them too when a build has run.
  ...MANIFEST.buildOutput.map((dir) => ({ dir, contracts: CONTRACTS })),
];

let updated = 0;
for (const target of TARGETS) {
  const dir = path.join(ROOT, target.dir);
  if (!fs.existsSync(dir)) {
    console.log(`skip (missing): ${target.dir}`);
    continue;
  }
  for (const name of target.contracts) {
    const artifactPath = path.join(ARTIFACTS, `${name}.sol`, `${name}.json`);
    const destPath = path.join(dir, `${name}.json`);
    if (!fs.existsSync(artifactPath)) {
      console.error(`missing artifact: ${artifactPath} (run: npx hardhat compile)`);
      process.exitCode = 1;
      continue;
    }
    if (!fs.existsSync(destPath)) {
      // Only refresh copies that already exist; adding a new ABI file is a
      // packaging decision, not something a sync script should make.
      console.log(`skip (not present): ${target.dir}/${name}.json`);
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
      console.log(`updated: ${target.dir}/${name}.json`);
      updated++;
    } else {
      console.log(`unchanged: ${target.dir}/${name}.json`);
    }
  }
}

console.log(`\n${updated} ABI file(s) updated.`);
