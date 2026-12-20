/**
 * The December escrow, from a private key, on Base Sepolia.
 *
 * The escrow was upgraded to the attestation surface: submitWork takes a signed
 * attestation rather than a bare hash. These helpers use the same builder the
 * proof harness uses (proof/lib/attestation.mjs), so a live script exercises the
 * real submission path instead of a form the contract no longer accepts.
 */
import { readFileSync } from "node:fs";
import { ethers } from "ethers";
import { attestationArgs } from "../../../proof/lib/attestation.mjs";

export const RPC = process.env.COVENANT_RPC ?? "https://base-sepolia.publicnode.com";
export const ESCROW = process.env.COVENANT_ESCROW_ADDRESS ?? "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";

export const ESCROW_ABI = [
  "function createTask(address worker, uint128 amount, uint32 deadline, bytes32 metaHash) payable returns (uint256)",
  "function submitWork(uint256 taskId, (uint8 version, uint256 taskId, uint256 chainId, address escrow, address worker, bytes20 commit, bytes32 repoHash, bytes32 pathHash, bytes32 artifactHash, bytes32 keyFingerprint, uint8 keyScheme, uint64 issuedAt) att, string repoUrl, string path, bytes keyMaterial, bytes workerSignature)",
  "function completeTask(uint256 taskId, bytes clientSignature)",
  "function getTask(uint256 taskId) view returns (address client, address worker, uint128 amount, uint32 deadline, uint8 status, uint8 disputeCount, bytes32 metaHash)",
  "function taskCount() view returns (uint256)",
];

export function provider() {
  // staticNetwork: the chain id is known, so ethers must not spend its first
  // seconds detecting it - on a public endpoint that detection is what fails
  // with "failed to detect network" before a single call is made.
  return new ethers.JsonRpcProvider(RPC, 84532, { staticNetwork: true, cacheTimeout: 0, batchMaxCount: 1 });
}

function keyFrom(path) {
  const raw = readFileSync(path, "utf-8").trim();
  return raw.startsWith("0x") ? raw : `0x${raw}`;
}

export function signer(which, prov = provider()) {
  const paths = {
    verifier: "/home/sandbox/.vault/covenant-base-sepolia-verifier-fd6e6b/password",
    deployer: "/home/sandbox/.vault/covenant-base-sepolia-deployer-4fdd5d/password",
  };
  const path = paths[which];
  if (!path) throw new Error(`no key named ${which}`);
  return new ethers.Wallet(keyFrom(path), prov);
}

export function escrow(prov = provider()) {
  return new ethers.Contract(ESCROW, ESCROW_ABI, prov);
}

/**
 * The tree a commit points at, from GitHub. The attestation carries the tree, not
 * the commit, and the verifier refuses to score a tree that is not the one the
 * attestation names - so a live submission has to attest the real tree, not the
 * deterministic placeholder the proof harness uses.
 */
export async function treeOf(repoUrl, commit) {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/.exec(repoUrl.replace(/\.git$/, ""));
  if (!m) throw new Error(`cannot read a tree for ${repoUrl}: only github.com repositories are supported here`);
  const res = await fetch(`https://api.github.com/repos/${m[1]}/${m[2]}/commits/${commit}`);
  if (!res.ok) throw new Error(`github returned ${res.status} for ${repoUrl}@${commit}`);
  const body = await res.json();
  return body.commit.tree.sha;
}

/** Create a task and submit it with a signed attestation. */
export async function createAndSubmit({ client, worker, repoUrl, commit, amountWei = 1n, hours = 2 }) {
  const prov = provider();
  const e = escrow(prov);
  const attestation = `covenant://repo?url=${encodeURIComponent(repoUrl)}&commit=${commit}`;
  const metaHash = ethers.keccak256(ethers.toUtf8Bytes(attestation));
  const latest = await prov.getBlock("latest");
  const deadline = latest.timestamp + hours * 3600;
  const create = await e.connect(client).createTask(worker.address, amountWei, deadline, metaHash, { value: amountWei });
  await create.wait();
  const taskId = await e.taskCount();
  const tree = process.env.TREE_SHA ?? (await treeOf(repoUrl, commit));
  const args = await attestationArgs(e.connect(prov), worker, taskId, { repoUrl, commit: `0x${commit}`, tree });
  const submit = await e.connect(worker).submitWork(taskId, ...args);
  await submit.wait();
  return { taskId, attestation, metaHash, tree, createTx: create.hash, submitTx: submit.hash };
}
