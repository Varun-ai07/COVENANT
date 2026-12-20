#!/usr/bin/env node
/**
 * Fail when the address tables the clients ship disagree with the deployment
 * record, or with each other.
 *
 * Six files carry Base Sepolia addresses: the canonical shared-types package,
 * the MCP's inlined copy (the one that ships in the tarball), the CLI's
 * CONTRACTS map, the ElizaOS plugin's V5_ADDRESSES, the monitoring service's
 * CONTRACTS map and the Python SDK's DEFAULT_ADDRESSES.
 *
 * Two drifts are on record. The V5 redeploy on 2026-06-26 updated three tables
 * and missed shared-types, so the published SDK kept pointing at the previous
 * TrainingMarketplace, GrantProgram and RevisionManager. Then the redeploy on
 * 2026-12-20 moved every V5 contract and updated no table at all, because this
 * check still validated against the June record. Both went unnoticed because
 * nothing compared the tables to the deployment that is actually current.
 *
 * contracts/v5/deployed-addresses.baseSepolia.json is the record of what is
 * deployed now, and it is the source of truth here. The older
 * contracts/v5/deployed-addresses.json and contracts/deployed-addresses.json
 * (V1) are read too, so that names the current deployment does not cover — the
 * router, the V1 verifiers — are still pinned to the deployment that owns them.
 *
 * Exit codes: 0 in agreement, 1 a table disagrees or a current address is missing.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

const CURRENT_RECORD_FILE = "contracts/v5/deployed-addresses.baseSepolia.json";
const CURRENT_RECORD = JSON.parse(read(CURRENT_RECORD_FILE)).contracts;
const PREVIOUS_V5_RECORD = JSON.parse(read("contracts/v5/deployed-addresses.json")).contracts;
const V1_RECORD = JSON.parse(read("contracts/deployed-addresses.json"));
const CURRENT = Object.keys(CURRENT_RECORD);
const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * The five V1 names the tables also carry. They are not V1 contracts any more:
 * each one is an alias for the V5 contract that replaced it, and a table must
 * point it at that replacement. The one exception is the MCP, whose tools call
 * the settlement stream through the ReceiptVerifier name, so it may also point
 * there.
 */
const V1_ALIASES = {
  AgentRegistry: ["CovenantIdentity"],
  TaskEscrow: ["CovenantEscrow"],
  ReceiptVerifier: ["CovenantAttestation", "CovenantSettlement"],
  DisputeArbitration: ["CovenantArbitration"],
  AgentInsurance: ["InsurancePool"],
};

/**
 * Every other address the deployment records pin, keyed by contract name. The
 * current V5 record wins over the June one, and the June one over the V1
 * record: a name that appears in several is the contract the newest deployment
 * actually put on chain.
 */
const TRUTH = new Map();
for (const record of [V1_RECORD, PREVIOUS_V5_RECORD, CURRENT_RECORD]) {
  for (const [name, address] of Object.entries(record)) {
    if (typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address)) TRUTH.set(name, address);
  }
}
for (const [name, address] of Object.entries(V1_RECORD.V5 ?? {})) {
  if (!TRUTH.has(name)) TRUTH.set(name, address);
}
for (const [name, address] of Object.entries(CURRENT_RECORD)) TRUTH.set(name, address);
for (const name of Object.keys(V1_ALIASES)) TRUTH.delete(name);

/**
 * The slice of each file that holds its Base Sepolia table. Slicing first keeps
 * the extractor away from the type declarations above it and from the other
 * chains' tables below. `complete` is false for a table that carries only the
 * contracts its plugin uses.
 */
const TABLES = [
  {
    file: "packages/shared-types/src/index.ts",
    from: "export const BASE_SEPOLIA_ADDRESSES",
    to: "\n};",
    separator: ":",
    complete: true,
  },
  {
    file: "mcp/src/shared-types.ts",
    from: "export const BASE_SEPOLIA_ADDRESSES",
    to: "\n};",
    separator: ":",
    complete: true,
  },
  {
    file: "cli/src/config.ts",
    from: "export const CONTRACTS",
    to: "\n};",
    separator: ":",
    complete: true,
  },
  {
    file: "elizaos-plugin/src/index.ts",
    from: "const V5_ADDRESSES",
    to: "\n};",
    separator: ":",
    complete: false,
  },
  {
    // The monitor names the V2 contracts it replaced, so it carries aliases for
    // them and must point at the same V5 contracts everything else does. It was
    // the seventh copy of the address table and the one nobody checked: its five
    // addresses matched no deployment record in the repo, which is how it came to
    // watch contracts three deployments old without a single red build.
    file: "monitoring/src/config.ts",
    from: "export const CONTRACTS",
    to: "\n} as const;",
    separator: ":",
    complete: false,
  },
  {
    file: "covenant-sdk-python/covenant_sdk/config.py",
    from: "84532: ContractAddresses(",
    to: "# Hardhat Local",
    separator: "=",
    complete: true,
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

  for (const [name, expected] of TRUTH) {
    const actual = addressOf(slice, name, table.separator);
    if (!actual) {
      if (table.complete && CURRENT.includes(name)) {
        problems.push(`${table.file}: no Base Sepolia address for ${name} (deployed at ${expected})`);
      }
      continue;
    }
    if (actual === ZERO) {
      problems.push(`${table.file}: ${name} is the zero address; it is deployed at ${expected}`);
    } else if (actual.toLowerCase() !== expected.toLowerCase()) {
      problems.push(`${table.file}: ${name} is ${actual}, deployed at ${expected}`);
    }
  }

  for (const [alias, replacements] of Object.entries(V1_ALIASES)) {
    const actual = addressOf(slice, alias, table.separator);
    if (!actual) {
      if (table.complete) {
        problems.push(`${table.file}: no Base Sepolia address for ${alias}`);
      }
      continue;
    }
    const permitted = replacements.map((name) => CURRENT_RECORD[name]);
    if (!permitted.some((address) => address && address.toLowerCase() === actual.toLowerCase())) {
      problems.push(
        `${table.file}: ${alias} is ${actual}; it is an alias for ${replacements.join(" or ")} ` +
          `(${permitted.join(", ")}), and the V1 contract it used to name is not the deployment`
      );
    }
  }
}

if (problems.length) {
  console.error(`Address tables disagree with ${CURRENT_RECORD_FILE}:\n`);
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error("\nThe deployment record is the source of truth. Fix the table, or fix the record if the");
  console.error("deployment really changed.");
  process.exit(1);
}

console.log(
  `Address check passed: ${CURRENT.length} contracts from ${CURRENT_RECORD_FILE} and ` +
    `${TRUTH.size - CURRENT.length} older addresses agree across ${TABLES.length} tables ` +
    `(shared-types, MCP, CLI, ElizaOS plugin, monitoring, Python SDK), aliases included.`
);
