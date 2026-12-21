#!/usr/bin/env node
/**
 * The binding checks that need a real repository: the tree id the record names
 * has to be the tree of the commit it names, and an attestation that is not bound
 * to a task must be refused rather than scored.
 *
 * Builds an honest pair and a forged pair from this checkout, then asserts the
 * refusal each one gets.
 *
 *   node verifier/conformance/binding-verify.mjs [--bin PATH]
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

const git = (...a) => execFileSync("git", ["-C", ROOT, ...a], { encoding: "utf-8" }).trim();
const call = (request) => JSON.parse(execFileSync(bin, ["binding"], { input: JSON.stringify(request), encoding: "utf-8" }));

let head;
try {
  head = git("rev-parse", "HEAD");
} catch {
  console.log("no git history here; the tree-id check needs a checkout");
  process.exit(0);
}
const parent = git("rev-parse", "HEAD~1");
const headTree = git("rev-parse", "HEAD^{tree}");

const taskId = "42";
const chainId = 84532;
const escrow = "0x1111111111111111111111111111111111111111";
const attest = (commit, artifactHash) =>
  call({
    op: "encode",
    input: {
      repoUrl: "https://github.com/Varun-ai07/COVENANT",
      commit,
      taskId,
      chainId,
      escrow,
      path: "",
      artifactHash,
      keyMaterial: "0x04deadbeef",
      keyScheme: 2,
      issuedAt: "1797784008",
      workerSignature: "0x1234",
    },
  }).attestation;

const expect = { taskId, chainId, escrow };
const honest = attest(head, ENGINE.artifactHashOf(headTree));
// The forgery: commit B's name over commit A's tree.
const forged = attest(parent, ENGINE.artifactHashOf(headTree));

const CASES = [
  ["honest pair, full expectation", { op: "verify", attestation: honest, expect, repoPath: ROOT }, "signer_recovery_not_supported"],
  ["forged pair, commit B with tree of A", { op: "verify", attestation: forged, expect, repoPath: ROOT }, "tree_id_mismatch"],
  ["no expectation", { op: "verify", attestation: honest, repoPath: ROOT }, "expectation_required"],
  [
    "explicit waiver",
    { op: "verify", attestation: honest, waiver: { iUnderstandThisDoesNotBindToATask: true }, repoPath: ROOT },
    "signer_recovery_not_supported",
  ],
  ["no repository supplied", { op: "verify", attestation: honest, expect }, "tree_id_unverified"],
  ["wrong task", { op: "verify", attestation: honest, expect: { ...expect, taskId: "43" }, repoPath: ROOT }, "task"],
];

let ok = true;
for (const [name, request, want] of CASES) {
  const answer = call(request);
  const got = answer.ok ? "ok" : String(answer.error ?? answer.refusal);
  const pass = want === "task" ? /names task 42, not 43/.test(got) : got.startsWith(want);
  ok = ok && pass;
  console.log(`${name.padEnd(36)} ${pass ? "ok  " : "FAIL"} ${got.slice(0, 90)}`);
}
console.log("");
console.log(ok ? "every binding refusal behaves" : "MISMATCH");
process.exitCode = ok ? 0 : 1;
