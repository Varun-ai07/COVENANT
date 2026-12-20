/**
 * Small helpers for putting real state on the local chain, shared by the
 * sections that need something to read (MCP, CLI, Python SDK).
 */
import { ethers } from "ethers";
import { provider, wallet, artifact, addrs } from "./chain.mjs";

export function contracts() {
  const p = provider();
  const a = addrs();
  return {
    p,
    identity: new ethers.Contract(a.identity, artifact("CovenantIdentity"), p),
    escrow: new ethers.Contract(a.escrow, artifact("CovenantEscrow"), p),
    arbitration: new ethers.Contract(a.arbitration, artifact("CovenantArbitration"), p),
    settlement: new ethers.Contract(a.settlement, artifact("CovenantSettlement"), p),
  };
}

/**
 * Rebuild every client handle on a fresh connection and read the chain through
 * it, after work that blocked this process for a long time.
 *
 * The verifier runs its sandboxed installs and tests with spawnSync, so the
 * section's event loop is frozen for the whole run and its pooled HTTP socket
 * sits idle long enough for the node to close it. The next transaction then
 * fails with "socket hang up" even though the chain never moved. Checking on a
 * new connection first turns that into a fact: either the chain answers (and
 * the stale socket was the problem) or the node is gone, and the error carries
 * its exit status instead of a bare socket error.
 */
export async function reconnectAfterBlock(label) {
  const fresh = contracts();
  const block = await fresh.p.getBlockNumber();
  const walletsFresh = wallets();
  observeLine(`${label}: chain answered on a fresh connection at block ${block}; client handles rebound`);
  return { ...fresh, ...walletsFresh, block };
}

function observeLine(text) {
  // proof/lib/checks.mjs prints through the section's own log; a plain line
  // keeps this helper usable from any section.
  console.log(`  observe  ${text}`);
}

export async function chainId() {
  return Number((await provider().getNetwork()).chainId);
}

export async function latestTimestamp() {
  return Number((await provider().getBlock("latest")).timestamp);
}

/** MIN_DEADLINE is one hour, so aim well past it. */
export async function futureDeadline() {
  return (await latestTimestamp()) + 4200;
}

export async function register(signer, stakeEth = "0.01", metadata = "proof") {
  const { identity } = contracts();
  const stake = ethers.parseEther(stakeEth);
  const tx = await identity.connect(signer).register(stake, ethers.id(metadata), { value: stake });
  await tx.wait();
  return tx.hash;
}

export async function createTask({ client, worker, amountEth = "0.1", meta = "proof-task" }) {
  const { escrow } = contracts();
  const amount = ethers.parseEther(amountEth);
  const deadline = await futureDeadline();
  const tx = await escrow
    .connect(client)
    .createTask(worker.address, amount, deadline, ethers.id(meta), { value: amount });
  await tx.wait();
  const id = await escrow.taskCount();
  return { id, amount, deadline, hash: tx.hash };
}

export async function submit({ worker, taskId, deliverable = "https://github.com/Varun-ai07/COVENANT" }) {
  const { escrow } = contracts();
  // A submission carries a signed attestation now: the escrow refuses a bare hash,
  // because a hash of a public URL proves nothing about who wrote the work.
  const { attestationArgs } = await import("./attestation.mjs");
  const args = await attestationArgs(escrow, worker, taskId, { repoUrl: deliverable });
  const tx = await escrow.connect(worker).submitWork(taskId, ...args);
  await tx.wait();
  return tx.hash;
}

/** The client's approval signature over (taskId, chainId, escrow). */
export async function clientApproval(client, taskId) {
  const { escrow } = contracts();
  const message = ethers.solidityPackedKeccak256(
    ["uint256", "uint256", "address"],
    [taskId, await chainId(), await escrow.getAddress()]
  );
  return client.signMessage(ethers.getBytes(message));
}

/**
 * Release a task the way the contract now requires: a verifier verdict at or
 * above the threshold, then the client's approval signature.
 */
export async function complete({ client, taskId, verifier, score = 85 }) {
  const { escrow } = contracts();
  const task = await taskRecord(taskId);
  await submitVerdict(verifier, {
    taskId,
    worker: task.worker,
    deliverableHash: task.metaHash,
    score,
  });
  const sig = await clientApproval(client, taskId);
  const tx = await escrow.connect(client).completeTask(taskId, sig);
  await tx.wait();
  return tx.hash;
}

export async function taskRecord(taskId) {
  const { escrow } = contracts();
  const t = await escrow.getTask(taskId);
  return {
    client: t[0],
    worker: t[1],
    amount: t[2],
    deadline: Number(t[3]),
    status: Number(t[4]),
    disputeCount: Number(t[5]),
    metaHash: t[6],
  };
}

export const STATUS = [
  "None",
  "Created",
  "Funded",
  "Submitted",
  "Disputed",
  "Completed",
  "Failed",
  "Cancelled",
  "Settled",
];

/**
 * The escrow releases money only on a verdict signed by its `verifier` address.
 * Mirrors CovenantEscrow.VERDICT_TYPEHASH and the domain the contract builds.
 */
export const VERDICT_TYPES = {
  Verdict: [
    { name: "taskId", type: "uint256" },
    { name: "worker", type: "address" },
    { name: "deliverableHash", type: "bytes32" },
    { name: "score", type: "uint16" },
    { name: "nonce", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
  ],
};

export async function verdictDomain(escrowAddress) {
  return {
    name: "CovenantEscrow",
    version: "5",
    chainId: await chainId(),
    verifyingContract: escrowAddress,
  };
}

export async function setVerifier(signer) {
  const { escrow } = contracts();
  const tx = await escrow.connect(signer).setVerifier(signer.address);
  await tx.wait();
  return tx.hash;
}

/** The identity only accepts reputation writes from its reputationAuthority. */
export async function setReputationAuthority(signer) {
  const { identity } = contracts();
  const { escrow } = contracts();
  const tx = await identity.connect(signer).setReputationAuthority(await escrow.getAddress());
  await tx.wait();
  return tx.hash;
}

export async function submitVerdict(verifier, { taskId, worker, deliverableHash, score, nonce = 1 }) {
  const { p, escrow } = contracts();
  const issuedAt = BigInt(Number((await p.getBlock("latest")).timestamp));
  const value = {
    taskId: BigInt(taskId),
    worker,
    deliverableHash,
    score,
    nonce: BigInt(nonce),
    issuedAt,
  };
  const signature = await verifier.signTypedData(await verdictDomain(await escrow.getAddress()), VERDICT_TYPES, value);
  const tx = await escrow
    .connect(verifier)
    .submitVerdict(value.taskId, value.score, value.nonce, value.issuedAt, signature);
  await tx.wait();
  return { ...value, signature, hash: tx.hash };
}

export function eth(v) {
  return `${ethers.formatEther(v)} ETH`;
}

export function wallets() {
  return { deployer: wallet(0), client: wallet(1), worker: wallet(2), fourth: wallet(3) };
}
