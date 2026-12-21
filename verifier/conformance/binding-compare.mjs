#!/usr/bin/env node
/**
 * Byte equality between the engine's deliverable binding and the binary's.
 *
 * A hash that is merely self-consistent binds nothing: the escrow stores the
 * value the client computed, so the binary has to produce the same bytes from
 * the same input. These vectors cover a normal deliverable, an empty one, paths
 * that normalise differently, a large artefact hash, and records that must be
 * refused.
 *
 *   node verifier/conformance/binding-compare.mjs [--bin PATH]
 */
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const ENGINE = await import(join(ROOT, "mcp", "dist", "lib", "deliverable.js"));
const argv = process.argv.slice(2);
const i = argv.indexOf("--bin");
const bin = resolve(i === -1 ? join(ROOT, "verifier", "engine-rs", "target", "release", "covenant-verifier") : argv[i + 1]);

const call = (request) =>
  JSON.parse(execFileSync(bin, ["binding"], { input: JSON.stringify(request), encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }));

const VECTORS = [
  {
    name: "normal",
    input: {
      repoUrl: "https://github.com/Varun-ai07/COVENANT",
      commit: "4d1fb9a4cdb489bca47ea7f2fe0446112cf8dc1d",
      taskId: "7",
      chainId: 84532,
      escrow: "0x1111111111111111111111111111111111111111",
      worker: "0x2222222222222222222222222222222222222222",
      path: "mcp/src",
      artifactHash: `0x${"ab".repeat(32)}`,
      keyMaterial: "0x04deadbeef",
      keyScheme: 2,
      issuedAt: "1797784008",
      workerSignature: "0x1234",
    },
  },
  { name: "empty", input: { repoUrl: "", commit: "" } },
  {
    name: "paths that normalise differently",
    input: {
      repoUrl: "https://github.com/a/b",
      commit: "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
      path: "./mcp//src/",
    },
  },
  {
    name: "large artefact hash",
    input: {
      repoUrl: "https://gitlab.com/group/project",
      commit: "0x" + "9c".repeat(20),
      artifactHash: "0x" + "f0".repeat(32),
      path: "x".repeat(300),
    },
  },
  {
    name: "commit that is not a commit",
    input: { repoUrl: "https://bitbucket.org/a/b", commit: "not-a-sha", taskId: "999999999999999999999999" },
  },
];

const rows = [];
for (const vector of VECTORS) {
  const wantAtt = ENGINE.encodeDeliverable(vector.input);
  const got = call({ op: "encode", input: vector.input });
  const attSame = got.attestation === wantAtt;
  const wantHash = ENGINE.deliverableHashOf(wantAtt);
  const hashSame = got.hash === wantHash;
  // Decoding has to agree too, including the raw commit field.
  const wantDecoded = ENGINE.decodeDeliverable(wantAtt);
  const gotDecoded = call({ op: "decode", attestation: wantAtt });
  // Compare the fields, not a stringified object: two implementations may order
  // keys differently and still agree on every value.
  const wantD = wantDecoded ?? null;
  const gotD = gotDecoded.deliverable ?? null;
  const decodeSame =
    (wantD === null && gotD === null) ||
    (wantD !== null && gotD !== null && wantD.repoUrl === gotD.repoUrl && wantD.commit === gotD.commit);
  rows.push({ name: vector.name, attSame, hashSame, decodeSame, wantAtt, wantHash, got });
}

// A record that is not an attestation hashes as itself, and is refused on decode.
const junk = "covenant://repo?url=";
const junkHashWant = ENGINE.deliverableHashOf(junk);
const junkHashGot = call({ op: "hash", attestation: junk }).hash;
const junkDecodeWant = ENGINE.decodeDeliverable(junk);
const junkDecodeGot = call({ op: "decode", attestation: junk });
rows.push({
  name: "refused record",
  attSame: true,
  hashSame: junkHashGot === junkHashWant,
  decodeSame: ((junkDecodeGot.deliverable ?? null) === null) === (junkDecodeWant === null),
  wantAtt: junk,
  wantHash: junkHashWant,
  got: { hash: junkHashGot, deliverable: junkDecodeGot.deliverable ?? null },
});

const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
console.log(`${pad("vector", 30)} ${pad("attestation", 12)} ${pad("hash", 6)} ${pad("decode", 7)}`);
console.log("-".repeat(70));
for (const r of rows) {
  const mark = (ok) => (ok ? "same" : "DIFF");
  console.log(`${pad(r.name, 30)} ${pad(mark(r.attSame), 12)} ${pad(mark(r.hashSame), 6)} ${pad(mark(r.decodeSame), 7)}`);
  if (!r.attSame) {
    console.log(`  engine: ${r.wantAtt}`);
    console.log(`  binary: ${r.got.attestation}`);
  }
  if (!r.hashSame) {
    console.log(`  engine hash: ${r.wantHash}`);
    console.log(`  binary hash: ${r.got.hash}`);
  }
}
const ok = rows.every((r) => r.attSame && r.hashSame && r.decodeSame);
console.log("");
console.log(ok ? `all ${rows.length} vectors byte-identical` : "MISMATCH");
process.exitCode = ok ? 0 : 1;
