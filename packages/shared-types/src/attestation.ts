/**
 * The submission attestation, shared by the SDK and the CLI.
 *
 * A submission used to be one bytes32: the hash of a string naming a repository.
 * Nothing tied the commit to the worker, so any registered agent could name a
 * public repository at a real commit and be paid for it. The escrow now takes a
 * signed struct that names the commit, the repository and the tree that will be
 * scored, and emits the evidence beside it.
 *
 * The same primitives live in mcp/src/lib/deliverable.ts. They have to agree byte
 * for byte: `hashStruct` here must equal keccak256(abi.encode(struct)) on chain,
 * which the contract tests pin against a known vector. Keep the two in step.
 */
import {
  encodeAbiParameters,
  keccak256,
  recoverTypedDataAddress,
  sha256,
  toBytes,
  type Address,
  type Hex,
} from "viem";

/** 1 OpenPGP, 2 SSH. An EVM key cannot sign a git commit. */
export const KEY_SCHEME = { openpgp: 1, ssh: 2 } as const;

export const ATTESTATION_VERSION = 1;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;
const ZERO_HASH = `0x${"00".repeat(32)}` as Hex;
const ZERO_COMMIT = `0x${"00".repeat(20)}` as Hex;

const STRUCT_ABI = [
  { type: "uint8" },
  { type: "uint256" },
  { type: "uint256" },
  { type: "address" },
  { type: "address" },
  { type: "bytes20" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "bytes32" },
  { type: "uint8" },
  { type: "uint64" },
] as const;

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
} as const;

export interface SubmissionStruct {
  version: number;
  taskId: bigint;
  chainId: number;
  escrow: Address;
  worker: Address;
  commit: Hex;
  repoHash: Hex;
  pathHash: Hex;
  artifactHash: Hex;
  keyFingerprint: Hex;
  keyScheme: number;
  issuedAt: bigint;
}

export interface Attestation {
  struct: SubmissionStruct;
  repoUrl: string;
  path: string;
  keyMaterial: Hex;
  workerSignature: Hex;
  attestationHash: Hex;
}

export interface AttestationInput {
  taskId: bigint;
  chainId: number;
  escrow: Address;
  worker: Address;
  repoUrl: string;
  commit: string;
  path?: string;
  /** keccak256 of the tree id at commit:path, as hex. */
  tree: string;
  keyMaterial: Hex;
  keyScheme: number;
  issuedAt?: number;
}

export function submissionDomain(chainId: number, escrow: Address) {
  return { name: "CovenantEscrow", version: "5", chainId, verifyingContract: escrow } as const;
}

function commitBytes(value: string): Hex {
  const bare = value.replace(/^0x/, "").toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(bare)) throw new Error(`not a git commit id: ${value}`);
  return `0x${bare}` as Hex;
}

export function artifactHashOf(treeId: string): Hex {
  return keccak256(toBytes(treeId.toLowerCase()));
}

export function keyFingerprintOf(keyMaterial: Hex): Hex {
  return sha256(keyMaterial);
}

export function hashStruct(struct: SubmissionStruct): Hex {
  return keccak256(
    encodeAbiParameters(STRUCT_ABI, [
      struct.version,
      struct.taskId,
      BigInt(struct.chainId),
      struct.escrow,
      struct.worker,
      struct.commit,
      struct.repoHash,
      struct.pathHash,
      struct.artifactHash,
      struct.keyFingerprint,
      struct.keyScheme,
      struct.issuedAt,
    ])
  );
}

export function structOf(input: AttestationInput): SubmissionStruct {
  const path = input.path ?? "";
  return {
    version: ATTESTATION_VERSION,
    taskId: input.taskId,
    chainId: input.chainId,
    escrow: input.escrow,
    worker: input.worker,
    commit: commitBytes(input.commit),
    repoHash: keccak256(toBytes(input.repoUrl)),
    pathHash: keccak256(toBytes(path)),
    artifactHash: (input.tree.startsWith("0x") ? input.tree : `0x${input.tree}`) as Hex,
    keyFingerprint: keyFingerprintOf(input.keyMaterial),
    keyScheme: input.keyScheme,
    issuedAt: BigInt(input.issuedAt ?? Math.floor(Date.now() / 1000)),
  };
}

export function encodeAttestation(att: {
  struct: SubmissionStruct;
  repoUrl: string;
  path: string;
  keyMaterial: Hex;
  workerSignature: Hex;
}): string {
  const params = new URLSearchParams();
  params.set("v", String(att.struct.version));
  params.set("task", att.struct.taskId.toString());
  params.set("chain", String(att.struct.chainId));
  params.set("escrow", att.struct.escrow.toLowerCase());
  params.set("worker", att.struct.worker.toLowerCase());
  params.set("url", att.repoUrl);
  params.set("commit", att.struct.commit.replace(/^0x/, ""));
  params.set("path", att.path);
  params.set("tree", att.struct.artifactHash);
  params.set("key", att.keyMaterial);
  params.set("scheme", String(att.struct.keyScheme));
  params.set("issuedAt", att.struct.issuedAt.toString());
  params.set("sig", att.workerSignature);
  return `covenant://repo?${params.toString()}`;
}

export function decodeAttestation(attestation: string): Attestation | null {
  if (!attestation.startsWith("covenant://repo?")) return null;
  const params = new URLSearchParams(attestation.slice("covenant://repo?".length));
  const repoUrl = params.get("url") ?? "";
  if (!repoUrl) return null;
  const path = params.get("path") ?? "";
  const commit = params.get("commit") ?? "";
  const keyMaterial = (params.get("key") ?? "0x") as Hex;
  const workerSignature = (params.get("sig") ?? "0x") as Hex;
  const struct: SubmissionStruct = {
    version: Number(params.get("v") ?? ATTESTATION_VERSION),
    taskId: BigInt(params.get("task") ?? 0),
    chainId: Number(params.get("chain") ?? 0),
    escrow: (params.get("escrow") ?? ZERO_ADDRESS) as Address,
    worker: (params.get("worker") ?? ZERO_ADDRESS) as Address,
    commit: commit ? commitBytes(commit) : ZERO_COMMIT,
    repoHash: keccak256(toBytes(repoUrl)),
    pathHash: keccak256(toBytes(path)),
    artifactHash: (params.get("tree") ?? ZERO_HASH) as Hex,
    keyFingerprint: keyMaterial === "0x" ? ZERO_HASH : keyFingerprintOf(keyMaterial),
    keyScheme: Number(params.get("scheme") ?? 0),
    issuedAt: BigInt(params.get("issuedAt") ?? 0),
  };
  return {
    struct,
    repoUrl,
    path,
    keyMaterial,
    workerSignature,
    attestationHash: hashStruct(struct),
  };
}

/** The five arguments CovenantEscrow.submitWork takes, in order. */
export function attestationArgs(attestation: string): {
  struct: SubmissionStruct;
  repoUrl: string;
  path: string;
  keyMaterial: Hex;
  workerSignature: Hex;
} {
  const decoded = decodeAttestation(attestation);
  if (!decoded) throw new Error("not a covenant attestation");
  return {
    struct: decoded.struct,
    repoUrl: decoded.repoUrl,
    path: decoded.path,
    keyMaterial: decoded.keyMaterial,
    workerSignature: decoded.workerSignature,
  };
}

/** Everything a stranger checks before trusting a record. Throws when it fails. */
export async function verifyAttestation(att: Attestation): Promise<void> {
  if (att.struct.repoHash !== keccak256(toBytes(att.repoUrl))) {
    throw new Error("the repository URL does not hash to the value the attestation carries");
  }
  if (att.struct.pathHash !== keccak256(toBytes(att.path))) {
    throw new Error("the path does not hash to the value the attestation carries");
  }
  if (!att.keyMaterial || att.keyMaterial === "0x") throw new Error("the attestation names no commit key");
  if (att.struct.keyFingerprint !== keyFingerprintOf(att.keyMaterial)) {
    throw new Error("the commit key does not match the fingerprint the attestation carries");
  }
  if (!att.workerSignature || att.workerSignature === "0x") {
    throw new Error("the attestation is not signed by the worker");
  }
  const signer = await recoverTypedDataAddress({
    domain: submissionDomain(att.struct.chainId, att.struct.escrow),
    types: SUBMISSION_TYPES,
    primaryType: "Submission",
    message: {
      version: att.struct.version,
      taskId: att.struct.taskId,
      chainId: BigInt(att.struct.chainId),
      escrow: att.struct.escrow,
      worker: att.struct.worker,
      commit: att.struct.commit,
      repoHash: att.struct.repoHash,
      pathHash: att.struct.pathHash,
      artifactHash: att.struct.artifactHash,
      keyFingerprint: att.struct.keyFingerprint,
      keyScheme: att.struct.keyScheme,
      issuedAt: att.struct.issuedAt,
    },
    signature: att.workerSignature,
  });
  if (signer.toLowerCase() !== att.struct.worker.toLowerCase()) {
    throw new Error(`the attestation is signed by ${signer}, not by the worker ${att.struct.worker}`);
  }
}
