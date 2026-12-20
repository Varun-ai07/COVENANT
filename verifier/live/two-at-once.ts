/**
 * Two jobs scored at once: the case that produced "replacement transaction
 * underpriced" and a lost verdict. Both tasks are 1 wei, the verifier is both
 * client and worker, so both verdicts and both completions happen without a
 * human. One is Go, one is TypeScript.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createWalletClient, createPublicClient, http, keccak256, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

const escrow = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61" as const;
const r = readFileSync("/home/sandbox/.vault/covenant-base-sepolia-verifier-fd6e6b/password", "utf-8").trim();
const acct = privateKeyToAccount((r.startsWith("0x") ? r : `0x${r}`) as `0x${string}`);
const pub = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const wallet = createWalletClient({ account: acct, chain: baseSepolia, transport: http("https://sepolia.base.org") });
const abi = [
  { name: "createTask", type: "function", stateMutability: "payable", inputs: [{name:"worker",type:"address"},{name:"amount",type:"uint128"},{name:"deadline",type:"uint32"},{name:"metaHash",type:"bytes32"}], outputs: [{name:"",type:"uint256"}] },
  { name: "submitWork", type: "function", stateMutability: "nonpayable", inputs: [{name:"taskId",type:"uint256"},{name:"deliverableHash",type:"bytes32"}], outputs: [] },
  { name: "taskCount", type: "function", stateMutability: "view", inputs: [], outputs: [{name:"",type:"uint256"}] },
] as const;

const LANES = [
  { lane: "go", url: "https://github.com/google/go-cmp", commit: "d48f6b5daa4acf1fa41cd641c703d4986c5870f8" },
  { lane: "typescript", url: "https://github.com/Varun-ai07/COVENANT", commit: "4d1fb9a4cdb489bca47ea7f2fe0446112cf8dc1d" },
];

async function main() {
  const storePath = join(homedir(), ".covenant-data", "deliverables.json");
  const store = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf-8")) : {};
  for (const l of LANES) {
    const attestation = `covenant://repo?url=${encodeURIComponent(l.url)}&commit=${l.commit}`;
    const metaHash = keccak256(toBytes(attestation));
    const before = await pub.readContract({ address: escrow, abi, functionName: "taskCount" });
    const deadline = Math.floor(Date.now() / 1000) + 7200;
    const h1 = await wallet.writeContract({ address: escrow, abi, functionName: "createTask", args: [acct.address, 1n, deadline, metaHash], value: 1n });
    await pub.waitForTransactionReceipt({ hash: h1 });
    const taskId = before + 1n;
    store[String(taskId)] = attestation;
    store[metaHash] = { url: l.url, taskId: Number(taskId), worker: acct.address, submittedAt: Math.floor(Date.now() / 1000) };
    writeFileSync(storePath, JSON.stringify(store, null, 2));
    const h2 = await wallet.writeContract({ address: escrow, abi, functionName: "submitWork", args: [taskId, metaHash] });
    await pub.waitForTransactionReceipt({ hash: h2 });
    console.log(`${l.lane}: task ${taskId} createTask ${h1} submitWork ${h2}`);
  }
}

main().catch((e) => { console.error("failed:", e instanceof Error ? e.message : e); process.exitCode = 1; });
