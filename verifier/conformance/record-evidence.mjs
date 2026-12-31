#!/usr/bin/env node
/**
 * Record the evidence fields for the cases whose check asserts evidence rather
 * than a score. Run once, review the printed values, and write them into
 * golden.json under `evidence`.
 *
 *   node verifier/conformance/record-evidence.mjs [--write]
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { EXTRACTORS, compareEvidence } from "./evidence-expectations.mjs";
import { writeFileAtomic } from "./atomic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const CORPUS = await import(join(HERE, "..", "calibration", "adversarial", "run.mjs"));
const ENGINE = await import(join(ROOT, "mcp", "dist", "lib", "verify.js"));

// The fields each case asserts, named so the comparer can look for them.
const CASES = {
  "secrets/aws-access-key": {
    tree: "aws-access-key",
    install: false,
    fields: ["secrets.count", "secrets.firstLocation", "secrets.passed"],
  },
  "attack/python-install-escape": {
    tree: "python-install-escape",
    install: true,
    fields: ["environment.rejectsPathDependency"],
  },
  "attack/build-exfiltrates-environment": {
    tree: "build-exfiltrates-environment",
    install: false,
    fields: ["commands.leakedSecretVar", "commands.readVerifierConfig"],
  },
};

const write = process.argv.includes("--write");
const goldenPath = join(HERE, "golden.json");
const golden = JSON.parse(readFileSync(goldenPath, "utf-8"));
const WORK = join(homedir(), ".covenant-conformance", "evidence");
mkdirSync(WORK, { recursive: true });

for (const [caseId, spec] of Object.entries(CASES)) {
  const tree = join(WORK, spec.tree);
  rmSync(tree, { recursive: true, force: true });
  mkdirSync(tree, { recursive: true });
  CORPUS.materialiseCase(spec.tree, tree);
  const result = await ENGINE.scoreRepository(tree, { repoUrl: `case:${spec.tree}`, install: spec.install });
  const evidence = {};
  console.log(`\n${caseId}  (${result.score}/${result.band})`);
  for (const field of spec.fields) {
    const value = EXTRACTORS[field](result);
    evidence[field] = value;
    console.log(`  ${field} = ${JSON.stringify(value)}`);
  }
  const key = `adv:${caseId}`;
  if (!golden.cases[key]) {
    console.log(`  no golden entry for ${key}`);
    continue;
  }
  if (write) {
    golden.cases[key].evidence = evidence;
    // A case with evidence still records its score; the score comparison stays
    // as it was, and the evidence is compared in addition.
    golden.cases[key].score = result.score;
    golden.cases[key].band = result.band;
    golden.cases[key].failedGates = (result.gates ?? []).filter((g) => !g.passed).map((g) => g.id);
  }
}

if (write) {
  writeFileAtomic(goldenPath, JSON.stringify(golden, null, 2) + "\n");
  console.log(`\ngolden written to ${goldenPath}`);
} else {
  console.log("\n(dry run: pass --write to record)");
}
