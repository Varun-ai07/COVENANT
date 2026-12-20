/**
 * Shared helper for the verifier verdict (EIP-712) used by CovenantEscrow.
 *
 * The escrow releases money only when a verdict signed by its `verifier` address
 * reports a score at or above `verificationThreshold`. Tests build that signature
 * here so every suite signs the same typed struct the contract verifies.
 */
const { ethers } = require("hardhat");

const VERDICT_TYPES = {
  Verdict: [
    { name: "taskId", type: "uint256" },
    { name: "worker", type: "address" },
    { name: "deliverableHash", type: "bytes32" },
    { name: "score", type: "uint16" },
    { name: "nonce", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
  ],
};

async function verdictDomain(escrow) {
  const escrowAddress = await escrow.getAddress();
  const { chainId } = await ethers.provider.getNetwork();
  return { name: "CovenantEscrow", version: "5", chainId, verifyingContract: escrowAddress };
}

/**
 * Sign a verdict. `worker`, `deliverableHash` and `taskId` are bound into the
 * digest, so a signature can only ever release the exact submission it names.
 */
async function signVerdict(escrow, verifier, { taskId, worker, deliverableHash, score, nonce, issuedAt }) {
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  // Since submissions carry an attestation, the deliverable a verdict must name is
  // whatever the escrow stored at submission, not a hash the test made up. Callers
  // that want to sign a verdict for a *different* deliverable still pass one.
  if (deliverableHash === undefined) {
    deliverableHash = (await escrow.getTask(taskId)).metaHash;
  }
  const value = {
    taskId: BigInt(taskId),
    worker,
    deliverableHash,
    score,
    nonce: BigInt(nonce ?? 1),
    issuedAt: BigInt(issuedAt ?? now),
  };
  const signature = await verifier.signTypedData(await verdictDomain(escrow), VERDICT_TYPES, value);
  return { ...value, signature };
}

/** Sign and submit in one step. Returns the signed verdict (including its score). */
async function submitVerdict(escrow, verifier, { taskId, worker, deliverableHash, score, nonce, issuedAt }) {
  const signed = await signVerdict(escrow, verifier, { taskId, worker, deliverableHash, score, nonce, issuedAt });
  await escrow
    .connect(verifier)
    .submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature);
  return signed;
}

/** Client approval signature for completeTask. */
async function clientApproval(escrow, client, taskId) {
  const { chainId } = await ethers.provider.getNetwork();
  const message = ethers.solidityPackedKeccak256(
    ["uint256", "uint256", "address"],
    [taskId, chainId, await escrow.getAddress()]
  );
  return client.signMessage(ethers.getBytes(message));
}

module.exports = { VERDICT_TYPES, verdictDomain, signVerdict, submitVerdict, clientApproval };
