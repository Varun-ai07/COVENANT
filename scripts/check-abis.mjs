#!/usr/bin/env node
/**
 * Fail when a committed ABI copy drifts from the compiled artifact.
 *
 * A stale ABI is how the clients silently broke: the contract grew
 * `totalEscrowed` and the MCP's copy of the escrow ABI still described the old
 * surface, so the server and both SDKs were talking to a contract they could not
 * describe. `contracts/scripts/sync-abis.cjs` regenerates the copies; this check
 * makes sure nobody forgets to run it.
 *
 *   cd contracts && npx hardhat compile
 *   node scripts/check-abis.mjs          # from the repo root, or anywhere
 *
 * Exit codes: 0 in sync, 1 drift found, 2 artifacts missing (run compile first).
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const CONTRACTS_DIR = join(ROOT, "contracts");
const ARTIFACTS = join(CONTRACTS_DIR, "artifacts", "contracts", "v5", "core");
const MANIFEST = JSON.parse(readFileSync(join(CONTRACTS_DIR, "scripts", "abi-copies.json"), "utf8"));

const signatureOf = (entry) =>
  `${entry.type}:${entry.name || ""}(${(entry.inputs || []).map((i) => i.type).join(",")})`;

function describeDrift(artifactAbi, copyAbi) {
  const artifact = new Set(artifactAbi.map(signatureOf));
  const copy = new Set(copyAbi.map(signatureOf));
  const missing = [...artifact].filter((s) => !copy.has(s));
  const extra = [...copy].filter((s) => !artifact.has(s));
  const lines = [];
  if (missing.length) lines.push(`    missing from the copy: ${missing.join(", ")}`);
  if (extra.length) lines.push(`    not in the artifact:  ${extra.join(", ")}`);
  if (!lines.length) lines.push(`    same signatures, different shape (${copyAbi.length} vs ${artifactAbi.length} entries)`);
  return lines.join("\n");
}

const targets = [...MANIFEST.copies, ...MANIFEST.buildOutput];

let missingArtifacts = 0;
const drift = [];

for (const contract of MANIFEST.contracts) {
  const artifactPath = join(ARTIFACTS, `${contract}.sol`, `${contract}.json`);
  if (!existsSync(artifactPath)) {
    missingArtifacts++;
    continue;
  }
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));

  for (const dir of targets) {
    const copyPath = join(ROOT, dir, `${contract}.json`);
    if (!existsSync(copyPath)) continue; // optional copies (build output) may be absent
    const copy = JSON.parse(readFileSync(copyPath, "utf8"));
    if (JSON.stringify(copy.abi) !== JSON.stringify(artifact.abi)) {
      drift.push({ path: join(dir, `${contract}.json`), detail: describeDrift(artifact.abi, copy.abi) });
    }
  }
}

if (missingArtifacts > 0) {
  console.error(
    `ABI check could not run: ${missingArtifacts} compiled artifact(s) missing.\n` +
      `Run: cd contracts && npx hardhat compile`
  );
  process.exit(2);
}

if (drift.length > 0) {
  console.error(`ABI drift: ${drift.length} copy(ies) do not match the compiled contracts.\n`);
  for (const d of drift) console.error(`  ${d.path}\n${d.detail}`);
  console.error(`\nFix: cd contracts && node scripts/sync-abis.cjs`);
  process.exit(1);
}

console.log(
  `ABI check passed: ${MANIFEST.contracts.length} contracts x ${targets.length} locations in sync with the compiled artifacts.`
);
