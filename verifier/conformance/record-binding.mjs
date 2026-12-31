#!/usr/bin/env node
/**
 * Record the engine's answers for the binding vectors into the golden, and check
 * the binary against them.
 *
 *   node verifier/conformance/record-binding.mjs           # dry run
 *   node verifier/conformance/record-binding.mjs --write   # record
 *   node verifier/conformance/record-binding.mjs --check    # compare the binary
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JUNK, VECTORS, answerFor, binaryCall, compareAnswer } from "./binding-vectors.mjs";
import { writeFileAtomic } from "./atomic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const ENGINE = await import(join(ROOT, "mcp", "dist", "lib", "deliverable.js"));
const bin = resolve(process.argv.includes("--bin") ? process.argv[process.argv.indexOf("--bin") + 1] : join(ROOT, "verifier", "engine-rs", "target", "release", "covenant-verifier"));
const goldenPath = join(HERE, "golden.json");
const golden = JSON.parse(readFileSync(goldenPath, "utf-8"));

const engineAnswer = (vector) => {
  const attestation = ENGINE.encodeDeliverable(vector.input);
  return {
    attestation,
    hash: ENGINE.deliverableHashOf(attestation),
    decode: ENGINE.decodeDeliverable(attestation) ?? null,
  };
};

const recorded = VECTORS.map((v) => ({ name: v.name, input: v.input, ...engineAnswer(v) }));
const junkAnswer = {
  attestation: JUNK,
  hash: ENGINE.deliverableHashOf(JUNK),
  decode: ENGINE.decodeDeliverable(JUNK) ?? null,
};

if (process.argv.includes("--write")) {
  golden.binding = { vectors: recorded, junk: junkAnswer };
  writeFileAtomic(goldenPath, JSON.stringify(golden, null, 2) + "\n");
  console.log(`recorded ${recorded.length} vectors into ${goldenPath}`);
}

if (process.argv.includes("--check")) {
  let ok = true;
  for (const [i, vector] of VECTORS.entries()) {
    const want = golden.binding?.vectors?.[i];
    const got = answerFor(bin, vector);
    const result = compareAnswer(want ?? {}, got);
    ok = ok && result.ok;
    console.log(`${vector.name.padEnd(30)} ${result.ok ? "same" : "DIFF"}`);
    for (const f of result.fields.filter((f) => f.status !== "MATCH")) {
      console.log(`  ${f.name}: want ${JSON.stringify(f.expected)}, got ${JSON.stringify(f.actual)} [${f.status}]`);
    }
  }
  // The junk vector asks the binary about a string that is not an attestation: it
  // must hash as itself and refuse to decode.
  const junkHash = binaryCall(bin, { op: "hash", attestation: JUNK }).hash;
  const junkDecoded = binaryCall(bin, { op: "decode", attestation: JUNK });
  const gotJunk = { attestation: JUNK, hash: junkHash, decode: junkDecoded.deliverable ?? null };
  const result = compareAnswer(golden.binding?.junk ?? {}, gotJunk);
  console.log(`${"refused record".padEnd(30)} ${result.ok ? "same" : "DIFF"}`);
  process.exitCode = ok && result.ok ? 0 : 1;
}

if (!process.argv.includes("--write") && !process.argv.includes("--check")) {
  console.log(JSON.stringify({ recorded, junkAnswer }, null, 2));
}
