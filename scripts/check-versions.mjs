#!/usr/bin/env node
// Single source of truth for the repo version.
//
// The root package.json "version" is authoritative. Every other package
// manifest, the Python distribution and the Python package __version__ must
// match it. Fails loudly instead of silently drifting.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

const expected = JSON.parse(read("package.json")).version;
if (!expected) {
  console.error("FAIL: root package.json has no version");
  process.exit(1);
}

const manifests = [
  "package.json",
  "packages/shared-types/package.json",
  "covenant-sdk/package.json",
  "mcp/package.json",
  "cli/package.json",
  "monitoring/package.json",
  "elizaos-plugin/package.json",
  "contracts/package.json",
];

const problems = [];

for (const rel of manifests) {
  const pkg = JSON.parse(read(rel));
  if (pkg.version !== expected) {
    problems.push(`${rel}: version ${pkg.version} != root ${expected}`);
  }
}

// Python: setup.py and covenant_sdk/__init__.py must agree with the repo.
const setupPy = read("covenant-sdk-python/setup.py");
const setupReadsVersion = /version\s*=\s*_read_version\(\)/.test(setupPy);
const setupVersion = setupPy.match(/version\s*=\s*"([^"]+)"/)?.[1];
if (!setupReadsVersion && setupVersion !== expected) {
  problems.push(`covenant-sdk-python/setup.py: version ${setupVersion} != root ${expected}`);
}

const pyInit = read("covenant-sdk-python/covenant_sdk/__init__.py");
const pyVersion = pyInit.match(/^__version__\s*=\s*"([^"]+)"/m)?.[1];
if (pyVersion !== expected) {
  problems.push(`covenant-sdk-python/covenant_sdk/__init__.py: __version__ ${pyVersion} != root ${expected}`);
}

// setup.py must read the version from the package, not hard-code its own.
if (!setupReadsVersion) {
  problems.push("covenant-sdk-python/setup.py: version is hard-coded; read it from covenant_sdk/__init__.py");
}

// MCP tool count: count registerTool() calls across every source module. Keep the
// list of expected files in sync with mcp/src/tools; the coverage assertion below
// makes a newly added module fail this guard before its tools can be omitted from
// the count. This avoids a hard-coded total that silently drifts.
const toolFiles = [
  "corven-agent", "corven-attest", "corven-batch", "corven-bounty", "corven-collective",
  "corven-encrypt", "corven-events", "corven-fiat", "corven-govern", "corven-grants",
  "corven-insurance", "corven-ipfs", "corven-market", "corven-match", "corven-message",
  "corven-multi", "corven-reputation", "corven-revision", "corven-router", "corven-stats",
  "corven-status", "corven-stream", "corven-task", "corven-training", "corven-verify",
  "corven-version", "corven-arbitration", "corven-wallet", "covenant-help", "disputes",
];
const toolsDirectory = join(root, "mcp/src/tools");
const sourceToolFiles = readdirSync(toolsDirectory, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
  .map((entry) => entry.name.slice(0, -3))
  .sort();
const listedToolFiles = [...toolFiles].sort();
const unlistedToolFiles = sourceToolFiles.filter((f) => !listedToolFiles.includes(f));
const missingToolFiles = listedToolFiles.filter((f) => !sourceToolFiles.includes(f));
if (unlistedToolFiles.length) {
  problems.push(`mcp/src/tools has unlisted file(s): ${unlistedToolFiles.map((f) => `${f}.ts`).join(", ")}`);
}
if (missingToolFiles.length) {
  problems.push(`tool file list contains missing file(s): ${missingToolFiles.map((f) => `${f}.ts`).join(", ")}`);
}

let toolCount = 0;
for (const f of toolFiles) {
  const src = read(`mcp/src/tools/${f}.ts`);
  toolCount += (src.match(/server\.registerTool\(/g) ?? []).length;
}

// Documentation must quote the same count derived from the tool modules.
for (const rel of ["README.md", "mcp/README.md", "CLAUDE.md"]) {
  const text = read(rel);
  const claimedCounts = [
    ...text.matchAll(/\b(\d+)\s+(?:(?:the|all|MCP|blockchain|COVENANT|`corven_\*`|`corven_`-prefixed)\s+)*tools?\b/gi),
    ...text.matchAll(/\bTools-(\d+)\b/gi),
  ].map((m) => Number(m[1]));
  const staleCounts = claimedCounts.filter((count) => count !== toolCount);
  if (staleCounts.length) {
    problems.push(`${rel}: stale tool count(s) (${staleCounts.join(", ")}); the server registers ${toolCount}`);
  }
}

if (problems.length) {
  console.error("Version / consistency check FAILED:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(`OK: repo version ${expected} across ${manifests.length} manifests + Python; ${toolCount} MCP tools; docs in sync`);
