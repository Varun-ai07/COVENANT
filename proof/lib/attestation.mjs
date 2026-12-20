import { ethers } from "ethers";
import { provider } from "./chain.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { schemeOf } from "../../mcp/dist/lib/commit-signature.js";

/**
 * The attestation a submission needs, for the proof scripts.
 *
 * The escrow refuses a bare hash now: a submission names the commit, the
 * repository and the tree that will be scored, and the worker signs it. These
 * helpers build one that is internally consistent, so the proofs exercise the
 * real path rather than a shortcut that no longer exists.
 *
 * The commit and the tree are deterministic strings here because the proofs test
 * the escrow and the settlement flow, not git. A real repository with a real
 * signed commit is what the verifier's own end-to-end test uses.
 */

export const SUBMISSION_TYPES = {
  Submission: [
    { name: "version", type: "uint8" },
    { name: "taskId", type: "uint256" },
    { name: "chainId", type: "uint256" },
    { name: "escrow", type: "address" },
    { name: "worker", type: "address" },
    { name: "commit", type: "bytes20" },
    { name: "repoHash", type: "bytes32" },
    { name: "pathHash", type: "bytes32" },
    { name: "artifactHash", type: "bytes32" },
    { name: "keyFingerprint", type: "bytes32" },
    { name: "keyScheme", type: "uint8" },
    { name: "issuedAt", type: "uint64" },
  ],
};

export const KEY_SCHEME = { openpgp: 1, ssh: 2 };

/**
 * Which scheme signed a commit, read out of the commit itself.
 *
 * The attestation's scheme byte is not a label a caller gets to choose: it says
 * which kind of key a verifier must use to check the commit, so it has to come
 * from the commit object. A GitHub commit signed with an uploaded GPG key is
 * openpgp (1); one signed with an ssh key is ssh (2). The detector is the
 * product's own, imported from the built verifier, so the proof cannot drift
 * from what the verifier will do with the same bytes.
 */
export function commitSignatureScheme(repoDir, commit) {
  const object = execFileSync("git", ["-C", repoDir, "cat-file", "-p", commit], { encoding: "utf8", timeout: 30000 });
  // A signature header is one line plus every following line indented by a
  // single space, so it is read line by line rather than by a regex over the
  // whole object: the armor's own blank line is stored as a line of one space,
  // which makes "everything up to the blank line" cut in the wrong place.
  const lines = object.split("\n");
  const start = lines.findIndex((l) => l.startsWith("gpgsig ") || l.startsWith("gpgsig-sha256 "));
  if (start < 0) return { scheme: null, armor: null };
  const parts = [lines[start].replace(/^gpgsig(-sha256)? /, "")];
  for (let i = start + 1; i < lines.length && lines[i].startsWith(" "); i++) parts.push(lines[i].slice(1));
  const armor = parts.join("\n").trim();
  return { scheme: schemeOf(armor), armor };
}

export function fakeGitIds(seed = "repo") {
  const hex = (label) => ethers.keccak256(ethers.toUtf8Bytes(`${label}:${seed}`)).slice(2, 42);
  return { commit: hex("commit"), tree: hex("tree") };
}

export function sha256Hex(bytes) {
  return "0x" + createHash("sha256").update(Buffer.from(ethers.getBytes(bytes))).digest("hex");
}

export async function submissionDomain(escrow) {
  const { chainId } = await provider().getNetwork();
  return { name: "CovenantEscrow", version: "5", chainId, verifyingContract: await escrow.getAddress() };
}

/** The five arguments submitWork takes, signed by the worker. */
export async function attestationArgs(escrow, signer, taskId, overrides = {}) {
  const repoUrl = overrides.repoUrl ?? "https://github.com/example/delivered";
  const path = overrides.path ?? "";
  const keyMaterial =
    overrides.keyMaterial ?? ethers.toUtf8Bytes("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITESTKEY covenant-proof");
  const ids = fakeGitIds(overrides.seed ?? String(taskId));
  const commit = overrides.commit ?? "0x" + ids.commit;
  const tree = overrides.tree ?? ids.tree;
  const now = (await provider().getBlock("latest")).timestamp;

  const struct = {
    version: 1,
    taskId: BigInt(taskId),
    chainId: overrides.chainId ?? (await provider().getNetwork()).chainId,
    escrow: overrides.escrow ?? (await escrow.getAddress()),
    worker: overrides.worker ?? signer.address,
    commit,
    repoHash: ethers.keccak256(ethers.toUtf8Bytes(repoUrl)),
    pathHash: ethers.keccak256(ethers.toUtf8Bytes(path)),
    artifactHash: ethers.keccak256(ethers.toUtf8Bytes(tree)),
    keyFingerprint: sha256Hex(keyMaterial),
    // Synthetic sections have no commit object, so they declare their scheme;
    // anything built on a real commit derives it (see commitSignatureScheme).
    keyScheme: overrides.keyScheme ?? KEY_SCHEME.ssh,
    issuedAt: BigInt(overrides.issuedAt ?? now),
  };
  const signature = await signer.signTypedData(await submissionDomain(escrow), SUBMISSION_TYPES, struct);
  return [struct, repoUrl, path, keyMaterial, signature];
}

export async function submitAttested(escrow, signer, taskId, overrides = {}) {
  const args = await attestationArgs(escrow, signer, taskId, overrides);
  const tx = await escrow.connect(signer).submitWork(taskId, ...args);
  await tx.wait();
  return tx.hash;
}
