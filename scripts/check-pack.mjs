#!/usr/bin/env node
// Release gate for the three publishable npm packages.
//
// Runs `npm pack --dry-run --json` for each package and fails when the tarball
// would ship something it must not: environment files, private keys, local
// source maps, test fixtures, or a missing entry point.
//
// This never publishes. It only inspects what a publish would contain.

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

const packages = [
  {
    dir: "mcp",
    name: "@varun-ai07/covenant-mcp",
    required: ["dist/index.js", "dist/cli.js", "dist/postinstall.js", "README.md", "package.json"],
  },
  {
    dir: "covenant-sdk",
    name: "@varun-ai07/covenant-sdk",
    required: ["dist/index.js", "dist/index.mjs", "dist/index.d.ts", "package.json"],
  },
  {
    dir: "cli",
    name: "@varun-ai07/covenant-cli",
    required: ["dist/index.js", "package.json"],
  },
];

const forbiddenPath = [
  [/\.env($|\.)/, "environment file"],
  [/\.map$/, "source map (points at build-machine paths)"],
  [/\.(pem|key|p12|pfx)$/, "key material"],
  [/(^|\/)(test|tests|__tests__)\//, "test fixture"],
  [/\.(sqlite|sqlite3|db)$/, "local database"],
  [/\.tgz$/, "stale tarball"],
  [/(^|\/)\.env\.example$/, "example env file"],
];

const secretPatterns = [
  /PRIVATE_KEY\s*=\s*0x[0-9a-fA-F]{64}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /(api[_-]?key|secret|mnemonic)\s*[:=]\s*["'][A-Za-z0-9_\- ]{20,}["']/i,
];

const problems = [];

for (const pkg of packages) {
  const cwd = join(root, pkg.dir);
  let raw;
  try {
    raw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    problems.push(`${pkg.dir}: npm pack --dry-run failed: ${err.message}`);
    continue;
  }

  const [info] = JSON.parse(raw);
  const files = info.files.map((f) => f.path);

  if (info.name !== pkg.name) {
    problems.push(`${pkg.dir}: package name is ${info.name}, expected ${pkg.name}`);
  }
  if (info.version !== repoVersion) {
    problems.push(`${pkg.dir}: packed version ${info.version} != repo version ${repoVersion}`);
  }

  for (const req of pkg.required) {
    if (!files.includes(req)) problems.push(`${pkg.dir}: tarball is missing ${req}`);
  }

  for (const file of files) {
    for (const [re, label] of forbiddenPath) {
      if (re.test(file)) problems.push(`${pkg.dir}: tarball contains ${label}: ${file}`);
    }
  }

  for (const file of files) {
    const abs = join(cwd, file);
    let size = 0;
    try {
      size = statSync(abs).size;
    } catch {
      continue;
    }
    if (size > 2_000_000) continue;
    const text = readFileSync(abs, "utf8");
    for (const re of secretPatterns) {
      const hit = text.match(re);
      if (hit) problems.push(`${pkg.dir}: ${file} looks like it contains a secret (${hit[0].slice(0, 24)}...)`);
    }
  }

  console.log(`${pkg.name}@${info.version}: ${files.length} files, ${(info.size / 1024).toFixed(1)} KiB packed`);
  for (const f of files) console.log(`    ${f}`);
}

if (problems.length) {
  console.error("\nPack check FAILED:");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log("\nOK: publish tarballs contain only build output, README and manifest");
