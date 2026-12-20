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

// The same numbers as SIGNATURE_SCHEMES in mcp/src/lib/commit-signature.ts. The
// Solidity job has no build of that package to import, so they are declared here
// too, and mcp/test/scheme-constants.test.ts reads this line and fails if the two
// definitions differ. Add a scheme in both places.
const KEY_SCHEME = { openpgp: 1, ssh: 2 };

/**
 * Which scheme signed a commit, read from the commit object.
 *
 * A test that declares the scheme agrees with itself and can disagree with the
 * verifier; this asks the commit. The two numbers below are the ones
 * `mcp/src/lib/commit-signature.ts` uses (`SIGNATURE_SCHEMES`), and the contracts
 * job has no build of that package to import, so if those ever change this helper
 * has to change with them - the live end-to-end is what catches a divergence,
 * because the verifier refuses a scheme the commit does not have.
 */
function schemeOfCommit(repoDir, ref) {
  const { execFileSync } = require("child_process");
  const object = execFileSync("git", ["-C", repoDir, "cat-file", "-p", ref], { encoding: "utf-8" });
  const lines = object.split("\n");
  const start = lines.findIndex((l) => l.startsWith("gpgsig ") || l.startsWith("gpgsig-sha256 "));
  if (start < 0) throw new Error(`commit ${ref} carries no signature`);
  // The armor's own blank line is stored as a line of one space, so the header is
  // read line by line: "everything up to the blank line" cuts the signature in
  // the wrong place.
  const parts = [lines[start].replace(/^gpgsig(-sha256)? /, "")];
  for (let i = start + 1; i < lines.length && lines[i].startsWith(" "); i++) parts.push(lines[i].slice(1));
  const armor = parts.join("\n").trim();
  if (armor.startsWith("-----BEGIN SSH SIGNATURE-----")) return KEY_SCHEME.ssh;
  if (armor.startsWith("-----BEGIN PGP SIGNATURE-----")) return KEY_SCHEME.openpgp;
  throw new Error(`commit ${ref} carries a signature this suite does not know: ${armor.slice(0, 40)}`);
}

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
  schemeOfCommit,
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
