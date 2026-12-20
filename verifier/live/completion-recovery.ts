/**
 * The completion leg, on chain, with a real dead endpoint for the first attempt.
 *
 * Task 11 is a 1 wei task whose worker and client are the verifier, so the whole
 * loop can be closed without moving real money. The verdict is signed and
 * submitted first; then the completion is attempted through a wallet client whose
 * first call goes to a genuinely unreachable endpoint (127.0.0.1:9, nothing
 * listening) and throws the real ECONNREFUSED, and whose retry goes to Base
 * Sepolia. If the retry rule is right, the task ends Completed on the second
 * attempt and the pending record is never written.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http, keccak256, toBytes, parseEther, formatEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { AutoVerifier } from "../../mcp/src/auto-verifier.js";
import { loadStore } from "../../mcp/src/lib/store.js";

const escrow = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61" as const;
const key = readFileSync("/home/sandbox/.vault/covenant-base-sepolia-verifier-fd6e6b/password", "utf-8").trim();
const acct = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`);
const pub = createPublicClient({ chain: baseSepolia, transport: http("https://sepolia.base.org") });
const wallet = createWalletClient({ account: acct, chain: baseSepolia, transport: http("https://sepolia.base.org") });
const abi = [
  { name: "createTask", type: "function", stateMutability: "payable", inputs: [{name:"worker",type:"address"},{name:"amount",type:"uint128"},{name:"deadline",type:"uint32"},{name:"metaHash",type:"bytes32"}], outputs: [{name:"",type:"uint256"}] },
  { name: "submitWork", type: "function", stateMutability: "nonpayable", inputs: [{name:"taskId",type:"uint256"},{name:"deliverableHash",type:"bytes32"}], outputs: [] },
  { name: "getTask", type: "function", stateMutability: "view", inputs: [{name:"",type:"uint256"}], outputs: [{name:"client",type:"address"},{name:"worker",type:"address"},{name:"amount",type:"uint128"},{name:"deadline",type:"uint32"},{name:"status",type:"uint8"},{name:"disputeCount",type:"uint8"},{name:"metaHash",type:"bytes32"}] },
  { name: "taskCount", type: "function", stateMutability: "view", inputs: [], outputs: [{name:"",type:"uint256"}] },
];

async function main() {
  const attestation = "covenant://repo?url=https%3A%2F%2Fgithub.com%2Fpallets%2Fitsdangerous&commit=672971d66a2ef9f85151e53283113f33d642dabd";
  const metaHash = keccak256(toBytes(attestation));
  const existing = process.env.TASK_ID ? BigInt(process.env.TASK_ID) : null;
  let taskId: bigint;
  if (existing !== null) {
    taskId = existing;
    console.log("reusing task", taskId.toString());
  } else {
    const before = await pub.readContract({ address: escrow, abi, functionName: "taskCount" });
    const deadline = Math.floor(Date.now() / 1000) + 7200;
    const h1 = await wallet.writeContract({ address: escrow, abi, functionName: "createTask", args: [acct.address, 1n, deadline, metaHash], value: 1n });
    await pub.waitForTransactionReceipt({ hash: h1 });
    taskId = before + 1n;
    console.log("createTask:", h1, "task", taskId.toString(), "reward 1 wei");
  }

  const storePath = join(homedir(), ".covenant-data", "deliverables.json");
  const all = existsSync(storePath) ? JSON.parse(readFileSync(storePath, "utf-8")) : {};
  all[String(taskId)] = attestation;
  all[metaHash] = { url: "https://github.com/pallets/itsdangerous", taskId: Number(taskId), worker: acct.address, submittedAt: Math.floor(Date.now() / 1000) };
  writeFileSync(storePath, JSON.stringify(all, null, 2));

  if (existing === null) {
    const h2 = await wallet.writeContract({ address: escrow, abi, functionName: "submitWork", args: [taskId, metaHash] });
    await pub.waitForTransactionReceipt({ hash: h2 });
    console.log("submitWork:", h2);
  }

  // The verdict, through the bot's real signing path (the worker is registered now).
  const { PremiumVerifierBot } = await import("../../agents/scripts/verifier-bot.js");
  const bot = new PremiumVerifierBot((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`, [acct.address]);
  const outcome = await bot.submitVerdict(taskId, { score: 97, verdict: "pass", commit: "672971d66a2ef9f85151e53283113f33d642dabd", repoUrl: "https://github.com/pallets/itsdangerous" } as never, attestation);
  console.log("verdict:", JSON.stringify(outcome, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

  // The completion, with a dead endpoint on the first attempt.
  const loop = new AutoVerifier({ privateKey: key.startsWith("0x") ? key : `0x${key}` });
  const anyLoop = loop as unknown as Record<string, unknown>;
  anyLoop.publicClient = { getChainId: async () => 84532 };
  anyLoop.chain = baseSepolia;
  const dead = createPublicClient({ transport: http("http://127.0.0.1:9") });
  let attempts = 0;
  anyLoop.walletClient = {
    account: acct,
    signMessage: (args: unknown) => acct.signMessage(args as never),
    writeContract: async (args: never) => {
      attempts++;
      if (attempts === 1) {
        // A real call to a real dead endpoint: whatever it throws is what the
        // retry rule has to classify.
        await dead.getBlockNumber();
      }
      return wallet.writeContract(args);
    },
  };
  await (loop as unknown as { completeSigned: (job: unknown) => Promise<void> }).completeSigned({
    taskId,
    worker: acct.address,
    deliverableHash: metaHash,
    repoUrl: "",
    status: "retrying",
    attempts: 0,
  });
  console.log("completion attempts:", attempts);

  const t = await pub.readContract({ address: escrow, abi, functionName: "getTask", args: [taskId] });
  console.log("task", taskId.toString(), "status:", Number(t[4]), "(5 = Completed)");
  const pending = loadStore<Record<string, unknown>>("pending_completions", {});
  console.log("pending records:", Object.keys(pending).length);
  console.log("verifier balance:", formatEther(await pub.getBalance({ address: acct.address })));
}

main().catch((e) => {
  console.error("failed:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
