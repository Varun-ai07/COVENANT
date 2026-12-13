#!/usr/bin/env node
/**
 * Fail when the address tables the clients ship disagree with the deployment
 * record, or with each other.
 *
 * Four files carry Base Sepolia addresses: the canonical shared-types package,
 * the MCP's inlined copy, the CLI's CONTRACTS map and the Python SDK's
 * DEFAULT_ADDRESSES. The V5 redeploy on 2026-06-26 updated three of them and
 * missed shared-types, so the published SDK kept pointing at the previous
 * TrainingMarketplace, GrantProgram and RevisionManager while every other
 * client used the new proxies. Nothing caught it, because no check compared the
 * tables.
 *
 * contracts/v5/deployed-addresses.json is the record of what was deployed. Every
 * table must agree with it on the ten V5 contracts.
 *
 * Exit codes: 0 in agreement, 1 a table disagrees or a V5 address is missing.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

const DEPLOYMENT = JSON.parse(read("contracts/v5/deployed-addresses.json")).contracts;
const V5 = Object.keys(DEPLOYMENT);
const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * The slice of each file that holds its Base Sepolia table. Slicing first keeps
 * the extractor away from the type declarations above it and from the other
 * chains' tables below.
 */
const TABLES = [
  {
    file: "packages/shared-types/src/index.ts",
    from: "export const BASE_SEPOLIA_ADDRESSES",
    to: "\n};",
    separator: ":",
  },
  {
    file: "mcp/src/shared-types.ts",
    from: "export const BASE_SEPOLIA_ADDRESSES",
    to: "\n};",
    separator: ":",
  },
  {
    file: "cli/src/config.ts",
    from: "export const CONTRACTS: Record<string, Address> = {",
    to: "\n};",
    separator: ":",
  },
  {
    file: "covenant-sdk-python/covenant_sdk/config.py",
    from: "84532: ContractAddresses(",
    to: "# Hardhat Local",
    separator: "=",
  },
];

/**
 * The address a table gives for one contract, or undefined. Searched per name so
 * the name that opens the slice cannot swallow the entry after it.
 */
function addressOf(text, name, separator) {
  const pattern = new RegExp(
    `\\b${name}\\s*${separator}[\\s\\S]{0,160}?"(0x[0-9a-fA-F]{40})"`
  );
  return text.match(pattern)?.[1];
}

const problems = [];

for (const table of TABLES) {
  const source = read(table.file);
  const start = source.indexOf(table.from);
  if (start === -1) {
    problems.push(`${table.file}: could not find "${table.from}" — the check needs updating with the file`);
    continue;
  }
  const end = source.indexOf(table.to, start);
  const slice = source.slice(start, end === -1 ? undefined : end);

  for (const name of V5) {
    const expected = DEPLOYMENT[name];
    const actual = addressOf(slice, name, table.separator);
    if (!actual) {
      problems.push(`${table.file}: no Base Sepolia address for ${name} (deployed at ${expected})`);
    } else if (actual === ZERO) {
      problems.push(`${table.file}: ${name} is the zero address; it is deployed at ${expected}`);
    } else if (actual.toLowerCase() !== expected.toLowerCase()) {
      problems.push(`${table.file}: ${name} is ${actual}, deployed at ${expected}`);
    }
  }
}

if (problems.length) {
  console.error("Address tables disagree with contracts/v5/deployed-addresses.json:\n");
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("\nThe deployment record is the source of truth. Fix the table, or fix the record if the");
  console.error("deployment really changed.");
  process.exit(1);
}

console.log(
  `Address check passed: ${V5.length} V5 contracts agree across ${TABLES.length} address tables ` +
    `(shared-types, MCP, CLI, Python SDK).`
);
