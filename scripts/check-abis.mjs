#!/usr/bin/env node
/**
 * Fail when a committed ABI copy drifts from the compiled artifact.
 *
 * A stale ABI is how the clients silently broke, twice. The MCP's copy of the
 * escrow ABI once described an old surface, so the server and both SDKs were
 * talking to a contract they could not describe. Then the extension copies went
 * stale: ParallelTaskBatch.json had no reclaimExpiredTask, taskReclaimed,
 * claimable or withdraw, MultiTokenEscrow.json had no submitWork and
 * AgentCollective.json had no refundMember, so the tools could not reach
 * functions the contracts had at all. Found by running the tools against a local
 * chain, not by reading them.
 *
 * `contracts/scripts/sync-abis.cjs` regenerates the copies from the artifacts.
 * This check makes sure nobody forgets to run it, and that a copy that cannot be
 * regenerated is named rather than skipped.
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
// --root lets a test run the check against a copy of the tree; without it the
// check runs against the repository it lives in.
const rootFlag = process.argv.indexOf("--root");
const ROOT = rootFlag > -1 ? resolve(process.argv[rootFlag + 1]) : resolve(HERE, "..");
const CONTRACTS_DIR = join(ROOT, "contracts");
const MANIFEST = JSON.parse(readFileSync(join(CONTRACTS_DIR, "scripts", "abi-copies.json"), "utf8"));
const ARTIFACT_ROOT = join(ROOT, MANIFEST.artifactRoot);

/** One signature per ABI entry, including outputs, so a changed return type counts. */
const signatureOf = (entry) =>
  `${entry.type}:${entry.name || ""}(${(entry.inputs || []).map((i) => i.type).join(",")})` +
  (entry.type === "function" || entry.type === "event"
    ? `->(${(entry.outputs || []).map((o) => o.type).join(",")})`
    : "");

const bySignature = (abi) => {
  const map = new Map();
  for (const entry of abi) map.set(signatureOf(entry), entry);
  return map;
};

function describeDrift(artifactAbi, copyAbi) {
  const artifact = bySignature(artifactAbi);
  const copy = bySignature(copyAbi);
  const missing = [...artifact.keys()].filter((s) => !copy.has(s));
  const extra = [...copy.keys()].filter((s) => !artifact.has(s));
  const changed = [...artifact.keys()].filter(
    (s) => copy.has(s) && JSON.stringify(copy.get(s)) !== JSON.stringify(artifact.get(s))
  );
  const lines = [];
  if (missing.length) lines.push(`    missing from the copy: ${missing.join(", ")}`);
  if (extra.length) lines.push(`    not in the artifact:  ${extra.join(", ")}`);
  if (changed.length) lines.push(`    same signature, different entry: ${changed.join(", ")}`);
  if (!lines.length) lines.push(`    same signatures, different order or metadata (${copyAbi.length} vs ${artifactAbi.length} entries)`);
  return lines.join("\n");
}

const targets = [...MANIFEST.copies, ...MANIFEST.buildOutput];

const missingArtifacts = [];
const drift = [];
let compared = 0;

// Copies come in two shapes: artifact-shaped objects with an `abi` member, and
// bare ABI arrays. The comparison is on the ABI either way.
const abiOf = (parsed) => (Array.isArray(parsed) ? parsed : parsed.abi);

for (const entry of MANIFEST.contracts) {
  const { artifact: artifactRel, copy: name } = entry;
  const artifactPath = join(ARTIFACT_ROOT, artifactRel);
  if (!existsSync(artifactPath)) {
    missingArtifacts.push(`${name} (${artifactRel})`);
    continue;
  }
  const artifactAbi = abiOf(JSON.parse(readFileSync(artifactPath, "utf8")));

  for (const dir of targets) {
    const copyPath = join(ROOT, dir, `${name}.json`);
    if (!existsSync(copyPath)) continue; // not every package ships every ABI
    const copyAbi = abiOf(JSON.parse(readFileSync(copyPath, "utf8")));
    compared++;
    if (JSON.stringify(copyAbi) !== JSON.stringify(artifactAbi)) {
      drift.push({ path: join(dir, `${name}.json`), detail: describeDrift(artifactAbi, copyAbi) });
    }
  }
}

// Generated manifests: rebuild in memory and compare, so a generator that was
// never re-run is caught the same way a stale copy is.
for (const generated of MANIFEST.generated || []) {
  const generatorPath = join(ROOT, generated.generator);
  const targetPath = join(ROOT, generated.path);
  if (!existsSync(targetPath)) {
    drift.push({ path: generated.path, detail: `    generated file is missing (run: ${generated.command})` });
    continue;
  }
  let built;
  try {
    const mod = await import(generatorPath);
    built = mod.buildAbis(ROOT);
  } catch (e) {
    console.error(
      `ABI check could not verify ${generated.path}: ${generated.generator} failed to run (${e.message}).\n` +
        `It needs the compiled artifacts and a working node toolchain.`
    );
    process.exitCode = 2;
    continue;
  }
  compared++;
  if (built !== readFileSync(targetPath, "utf8")) {
    drift.push({
      path: generated.path,
      detail: `    does not match what ${generated.generator} produces (run: ${generated.command})`,
    });
  }
}

if (missingArtifacts.length > 0) {
  console.error(
    `ABI check could not run: ${missingArtifacts.length} compiled artifact(s) missing.\n` +
      `  ${missingArtifacts.join("\n  ")}\n` +
      `Run: cd contracts && npx hardhat compile`
  );
  process.exit(2);
}

// Copies that cannot be regenerated from the hardhat artifacts are named, every
// run, with the toolchain they need. They are not silently skipped.
const unavailable = Object.entries(MANIFEST.unavailable || {});
if (unavailable.length) {
  console.warn(`ABI check: ${unavailable.length} manifest(s) cannot be verified from the hardhat artifacts:`);
  for (const [contract, why] of unavailable) console.warn(`  ${contract}: ${why}`);
}

if (drift.length > 0) {
  console.error(`\nABI drift: ${drift.length} copy(ies) do not match the compiled contracts.\n`);
  for (const d of drift) console.error(`  ${d.path}\n${d.detail}`);
  console.error(`\nFix: cd contracts && node scripts/sync-abis.cjs`);
  process.exit(1);
}

console.log(
  `ABI check passed: ${MANIFEST.contracts.length} contract copies x ${targets.length} locations in sync ` +
    `(${compared} file(s) compared, ${unavailable.length} named as unverifiable).`
);
