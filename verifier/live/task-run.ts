/**
 * Create and submit a task whose worker is the verifier's own registered,
 * staked address, so the loop has something real to find.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createWalletClient, createPublicClient, http, keccak256, toBytes, parseEther, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";


const key = (p: string) => { const r = readFileSync(p, "utf-8").trim(); return (r.startsWith("0x") ? r : `0x${r}`); };
const account = privateKeyToAccount(key("/home/sandbox/.vault/covenant-base-sepolia-verifier-fd6e6b/password") as `0x${string}`);
const escrow = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61" as const;
const pub = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const wallet = createWalletClient({ account, chain: baseSepolia, transport: http("https://sepolia.base.org") });
const abi = [
  { name: "createTask", type: "function", stateMutability: "payable", inputs: [{name:"worker",type:"address"},{name:"amount",type:"uint128"},{name:"deadline",type:"uint32"},{name:"metaHash",type:"bytes32"}], outputs: [{name:"",type:"uint256"}] },
  { name: "submitWork", type: "function", stateMutability: "nonpayable", inputs: [{name:"taskId",type:"uint256"},{name:"deliverableHash",type:"bytes32"}], outputs: [] },
  { name: "taskCount", type: "function", stateMutability: "view", inputs: [], outputs: [{name:"",type:"uint256"}] },
] as const;

async function main() {
  const repoUrl = process.env.REPO_URL ?? "https://github.com/pallets/itsdangerous";
  const commit = process.env.REPO_COMMIT ?? "672971d66a2ef9f85151e53283113f33d642dabd";
  const attestation = `covenant://repo?url=${encodeURIComponent(repoUrl)}&commit=${commit}`;
  const metaHash = keccak256(toBytes(attestation));
  const before = await pub.readContract({ address: escrow, abi, functionName: "taskCount" });
  const deadline = Math.floor(Date.now() / 1000) + 7200;
  const h1 = await wallet.writeContract({ address: escrow, abi, functionName: "createTask", args: [account.address, parseEther("0.0002"), deadline, metaHash], value: parseEther("0.0002") });
  console.log("createTask:", h1);
  await pub.waitForTransactionReceipt({ hash: h1 });
  const taskId = before + 1n;
  // The attestation the worker hands the verifier. Written straight into the
  // shared deliverable record the verifier reads (same shape recordDeliverable
  // writes); the escrow only ever sees its hash.
  const store = join(homedir(), ".covenant-data", "deliverables.json");
  const all = existsSync(store) ? JSON.parse(readFileSync(store, "utf-8")) : {};
  all[String(taskId)] = attestation;
  // The verifier resolves a submitted deliverable by its hash: the escrow stores
  // only keccak256(attestation), so the index that turns a hash back into a repo
  // is keyed by the hash.
  all[metaHash] = { url: repoUrl, taskId: Number(taskId), worker: account.address, submittedAt: Math.floor(Date.now() / 1000) };
  writeFileSync(store, JSON.stringify(all, null, 2));
  const h2 = await wallet.writeContract({ address: escrow, abi, functionName: "submitWork", args: [taskId, metaHash] });
  console.log("submitWork:", h2);
  await pub.waitForTransactionReceipt({ hash: h2 });
  console.log("taskId:", taskId.toString(), "worker:", account.address, "balance:", formatEther(await pub.getBalance({ address: account.address })));

}

main().catch((err) => {
  console.error("failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
