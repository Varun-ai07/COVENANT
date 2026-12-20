import { ethers } from "ethers";
import { provider } from "./chain.mjs";
import { createHash } from "node:crypto";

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
    keyScheme: KEY_SCHEME.ssh,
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
