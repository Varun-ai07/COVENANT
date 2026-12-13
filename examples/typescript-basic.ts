/**
 * COVENANT TypeScript SDK - basic usage.
 *
 * Reads work with a public client alone. Writes need a wallet client, because
 * registering an agent stakes ETH and creating a task locks the payment.
 *
 *   npm install @varun-ai07/covenant-sdk viem
 *   PRIVATE_KEY=0x... npx tsx typescript-basic.ts
 *
 * Without PRIVATE_KEY the script stops after the read half.
 */
import { CovenantSDK } from "@varun-ai07/covenant-sdk";
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  http,
  keccak256,
  parseEther,
  toBytes,
} from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";

const transport = http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org");
const publicClient = createPublicClient({ chain: baseSepolia, transport });

const privateKey = process.env.PRIVATE_KEY as `0x${string}` | undefined;
const walletClient = privateKey
  ? createWalletClient({ account: privateKeyToAccount(privateKey), chain: baseSepolia, transport })
  : undefined;

const sdk = new CovenantSDK({ chainId: 84532, publicClient, walletClient });

// ── Reads ────────────────────────────────────────────────────────────────────

const addresses = sdk.getAddresses();
console.log(`CovenantIdentity ${addresses.CovenantIdentity}`);
console.log(`CovenantEscrow   ${addresses.CovenantEscrow}`);

const agentCount = await sdk.getAgentCount();
const taskCount = await sdk.getTaskCount();
console.log(`agents ${agentCount}, tasks ${taskCount}`);

if (!walletClient) {
  console.log("Set PRIVATE_KEY to run the write half of this example.");
} else {
  // ── Writes ─────────────────────────────────────────────────────────────────

  const me = walletClient.account.address;
  const metadataRoot = keccak256(toBytes("examples/typescript-basic"));

  if (await sdk.isRegistered(me)) {
    console.log(`${me} is already registered`);
  } else {
    const txHash = await sdk.registerAgent(parseEther("0.001"), metadataRoot);
    await sdk.waitForTransaction(txHash);
    console.log(`registered ${me}: ${txHash}`);
  }

  const agent = await sdk.getAgent(me);
  console.log(`reputation ${agent.reputation}, stake ${formatEther(agent.stakedAmount)} ETH`);

  // Hire a worker. findAgents returns addresses; the first one that is not this
  // account is the worker this example hires.
  const candidates = await sdk.findAgents("data-analysis", 0);
  const worker = candidates.find((candidate) => candidate !== me);

  if (!worker) {
    console.log("No other worker is registered with the data-analysis capability.");
  } else {
    const payment = parseEther("0.005");
    const deadline = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
    const taskHash = await sdk.createTask(worker, payment, deadline, metadataRoot);
    const receipt = await sdk.waitForTransaction(taskHash);
    console.log(`task created in block ${receipt.blockNumber}: ${taskHash}`);

    const id = (await sdk.getTaskCount()) - 1n;
    const task = await sdk.getTask(id);
    console.log(`task ${id}: ${task.status}, ${formatEther(task.payment)} ETH to ${task.worker}`);
  }
}
