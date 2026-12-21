/**
 * The vectors both sides are asked about, and the comparison of their answers.
 *
 * Kept in one place so the recorded golden, the parity run and the standalone
 * comparison all ask exactly the same questions.
 */
import { execFileSync } from "node:child_process";

export const VECTORS = [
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

/** A string that is not an attestation: it must hash as itself and refuse to decode. */
export const JUNK = "covenant://repo?url=";

export const binaryCall = (bin, request) =>
  JSON.parse(execFileSync(bin, ["binding"], { input: JSON.stringify(request), encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }));

/** What the binary answers for one vector. */
export function answerFor(bin, vector) {
  const encoded = binaryCall(bin, { op: "encode", input: vector.input });
  const decoded = binaryCall(bin, { op: "decode", attestation: encoded.attestation });
  return {
    attestation: encoded.attestation,
    hash: encoded.hash,
    decode: decoded.deliverable ?? null,
  };
}

/**
 * Compare a recorded answer with what the binary produced. A field the record
 * names but the run does not produce is a failure, never a match.
 */
/** Key order is not a difference; two implementations may serialise either way. */
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  }
  return value;
}

export function compareAnswer(want, got) {
  const fields = [];
  const check = (name, a, b) => {
    let status;
    // null is a real answer here (a record that names no repository decodes to
    // null); only a field the run never produced is missing.
    if (a === undefined) status = "MISSING";
    else if (b === undefined) status = "MISSING";
    else if (JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))) status = "MATCH";
    else status = "DIFF";
    fields.push({ name, expected: a, actual: b, status });
  };
  check("attestation", want.attestation, got.attestation);
  check("hash", want.hash, got.hash);
  check("decode", want.decode ?? null, got.decode ?? null);
  return { ok: fields.every((f) => f.status === "MATCH"), fields };
}
