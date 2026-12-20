const { ethers } = require("hardhat");
const { createHash } = require("crypto");

/**
 * Build and sign a submission attestation the way a worker's client does.
 *
 * The escrow will not accept a submission without one, so every test that needs a
 * Submitted task goes through here rather than inventing a hash. The commit and
 * the tree are deterministic strings: these tests exercise the escrow's checks,
 * not git, and a real repository is only needed by the verifier's own tests.
 */

const SUBMISSION_TYPES = {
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

const KEY_SCHEME = { openpgp: 1, ssh: 2, secp256k1: 3 };

function sha256Hex(bytes) {
  return "0x" + createHash("sha256").update(Buffer.from(ethers.getBytes(bytes))).digest("hex");
}

/** A deterministic commit and tree id for a seed, both 20 bytes. */
function fakeGitIds(seed = "repo") {
  const hex = (label) => ethers.keccak256(ethers.toUtf8Bytes(`${label}:${seed}`)).slice(2, 42);
  return { commit: hex("commit"), tree: hex("tree") };
}

function artifactHashOf(treeHex) {
  return ethers.keccak256(ethers.toUtf8Bytes(treeHex));
}

async function domainFor(escrow) {
  const { chainId } = await ethers.provider.getNetwork();
  return {
    name: "CovenantEscrow",
    version: "5",
    chainId,
    verifyingContract: await escrow.getAddress(),
  };
}

/**
 * The five arguments submitWork takes, signed by `signer` (the worker).
 * Returns them as an array so a test can spread them into the call.
 */
async function attestationArgs(escrow, signer, taskId, overrides = {}) {
  const repoUrl = overrides.repoUrl ?? "https://github.com/example/delivered";
  const path = overrides.path ?? "";
  const keyMaterial = overrides.keyMaterial ?? ethers.toUtf8Bytes("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITESTKEY covenant-test");
  const ids = fakeGitIds(overrides.seed ?? String(taskId));
  const commit = overrides.commit ?? "0x" + ids.commit;
  const tree = overrides.tree ?? ids.tree;

  const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
  const issuedAt = overrides.issuedAt ?? now;

  const struct = {
    version: overrides.version ?? 1,
    taskId: overrides.taskId !== undefined ? BigInt(overrides.taskId) : BigInt(taskId),
    chainId: overrides.chainId ?? (await ethers.provider.getNetwork()).chainId,
    escrow: overrides.escrow ?? (await escrow.getAddress()),
    worker: overrides.worker ?? signer.address,
    commit,
    repoHash: overrides.repoHash ?? ethers.keccak256(ethers.toUtf8Bytes(repoUrl)),
    pathHash: overrides.pathHash ?? ethers.keccak256(ethers.toUtf8Bytes(path)),
    artifactHash: overrides.artifactHash ?? artifactHashOf(tree),
    keyFingerprint: overrides.keyFingerprint ?? sha256Hex(keyMaterial),
    keyScheme: overrides.keyScheme ?? KEY_SCHEME.ssh,
    issuedAt: BigInt(issuedAt),
  };

  const signature =
    overrides.signature ??
    (await signer.signTypedData(await domainFor(escrow), SUBMISSION_TYPES, struct));

  return [struct, repoUrl, path, keyMaterial, signature];
}

/** Submit as `signer` and return the struct plus the hash the escrow stored. */
async function submitAttested(escrow, signer, taskId, overrides = {}) {
  const args = await attestationArgs(escrow, signer, taskId, overrides);
  await escrow.connect(signer).submitWork(taskId, ...args);
  return { struct: args[0], args, attestationHash: hashStruct(args[0]) };
}

/** keccak256(abi.encode(struct)), which is what the escrow stores as metaHash. */
function hashStruct(struct) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      [
        "uint8",
        "uint256",
        "uint256",
        "address",
        "address",
        "bytes20",
        "bytes32",
        "bytes32",
        "bytes32",
        "bytes32",
        "uint8",
        "uint64",
      ],
      [
        struct.version,
        struct.taskId,
        struct.chainId,
        struct.escrow,
        struct.worker,
        struct.commit,
        struct.repoHash,
        struct.pathHash,
        struct.artifactHash,
        struct.keyFingerprint,
        struct.keyScheme,
        struct.issuedAt,
      ]
    )
  );
}

module.exports = {
  SUBMISSION_TYPES,
  KEY_SCHEME,
  attestationArgs,
  attestationHashOf: hashStruct,
  artifactHashOf,
  domainFor,
  fakeGitIds,
  hashStruct,
  sha256Hex,
  submitAttested,
};
