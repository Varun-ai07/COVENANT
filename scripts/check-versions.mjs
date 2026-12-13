#!/usr/bin/env node
// Single source of truth for the repo version.
//
// The root package.json "version" is authoritative. Every other package
// manifest, the Python distribution and the Python package __version__ must
// match it. Fails loudly instead of silently drifting.

import { readFileSync } from "node:fs";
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

// MCP tool count: the server registers one tool per registerTool() call.
const toolFiles = [
  "corven-agent", "corven-attest", "corven-batch", "corven-bounty", "corven-collective",
  "corven-encrypt", "corven-fiat", "corven-govern", "corven-grants", "corven-insurance",
  "corven-ipfs", "corven-market", "corven-match", "corven-message", "corven-multi",
  "corven-reputation", "corven-revision", "corven-router", "corven-stats", "corven-status",
  "corven-stream", "corven-task", "corven-training", "corven-verify", "corven-version",
  "corven-arbitration", "corven-wallet", "covenant-help", "disputes",
];
let toolCount = 0;
for (const f of toolFiles) {
  const src = read(`mcp/src/tools/${f}.ts`);
  toolCount += (src.match(/server\.registerTool\(/g) ?? []).length;
}
const EXPECTED_TOOLS = 33;
if (toolCount !== EXPECTED_TOOLS) {
  problems.push(`mcp/src/tools registers ${toolCount} tools, expected ${EXPECTED_TOOLS}`);
}

// Documentation must quote the same tool count.
for (const rel of ["README.md", "mcp/README.md", "CLAUDE.md"]) {
  const text = read(rel);
  const stale = text.match(/\b(?:25|28|29|32)\b[^\n]{0,24}\btools?\b/gi);
  if (stale) {
    problems.push(`${rel}: stale tool count (${stale.join(", ")}); the server registers ${EXPECTED_TOOLS}`);
  }
}

if (problems.length) {
  console.error("Version / consistency check FAILED:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(`OK: repo version ${expected} across ${manifests.length} manifests + Python; ${toolCount} MCP tools; docs in sync`);
