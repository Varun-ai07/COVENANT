/**
 * Finish the 1 wei tasks left Submitted, signing as each task's own client.
 * completeTask requires a client signature over keccak256(taskId, chainid, escrow).
 */
import { readFileSync } from "node:fs";
import { createWalletClient, createPublicClient, http, keccak256, encodePacked, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";

const escrow = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61" as const;
const key = (p: string) => { const r = readFileSync(p, "utf-8").trim(); return (r.startsWith("0x") ? r : `0x${r}`) as `0x${string}`; };
const deployer = privateKeyToAccount(key("/home/sandbox/.vault/covenant-base-sepolia-deployer-4fdd5d/password"));
const verifier = privateKeyToAccount(key("/home/sandbox/.vault/covenant-base-sepolia-verifier-fd6e6b/password"));
const pub = createPublicClient({ chain: baseSepolia, transport: http("https://base-sepolia.publicnode.com", { timeout: 20000 }) });
const abi = [
  { name: "completeTask", type: "function", stateMutability: "nonpayable", inputs: [{name:"taskId",type:"uint256"},{name:"clientSignature",type:"bytes"}], outputs: [] },
  { name: "getTask", type: "function", stateMutability: "view", inputs: [{name:"",type:"uint256"}], outputs: [{name:"client",type:"address"},{name:"worker",type:"address"},{name:"amount",type:"uint128"},{name:"deadline",type:"uint32"},{name:"status",type:"uint8"},{name:"disputeCount",type:"uint8"},{name:"metaHash",type:"bytes32"}] },
] as const;

async function main() {
  const ids = (process.env.TASK_IDS ?? "").split(",").map((s) => BigInt(s.trim())).filter(Boolean);
  for (const taskId of ids) {
    const t = await pub.readContract({ address: escrow, abi, functionName: "getTask", args: [taskId] });
    const client = (t[0] as string).toLowerCase();
    const status = Number(t[4]);
    if (status === 5) { console.log(`task ${taskId}: already Completed`); continue; }
    const signer = client === deployer.address.toLowerCase() ? deployer : client === verifier.address.toLowerCase() ? verifier : null;
    if (!signer) { console.log(`task ${taskId}: client ${client} is not a key we hold; not completing`); continue; }
    const message = keccak256(encodePacked(["uint256", "uint256", "address"], [taskId, 84532n, escrow]));
    const signature = await signer.signMessage({ message: { raw: message } });
    const wallet = createWalletClient({ account: signer, chain: baseSepolia, transport: http("https://base-sepolia.publicnode.com", { timeout: 20000 }) });
    try {
      const hash = await wallet.writeContract({ address: escrow, abi, functionName: "completeTask", args: [taskId, signature] });
      const rec = await pub.waitForTransactionReceipt({ hash });
      const after = await pub.readContract({ address: escrow, abi, functionName: "getTask", args: [taskId] });
      console.log(`task ${taskId}: completed as ${signer.address} tx ${hash} receipt ${rec.status} status ${Number(after[4])}`);
    } catch (e) {
      console.log(`task ${taskId}: completion failed: ${e instanceof Error ? e.message.slice(0, 160) : e}`);
    }
  }
  console.log("verifier balance:", formatEther(await pub.getBalance({ address: verifier.address })));
}

main().catch((e) => { console.error("failed:", e instanceof Error ? e.message : e); process.exitCode = 1; });
