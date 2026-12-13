/**
 * COVENANT TypeScript SDK - parallel batch.
 *
 * One client, several workers, one transaction. The batch escrows the sum of the
 * payments and settles each leg as its verdict lands; aggregateResults merges the
 * deliverables once every leg is in.
 *
 *   npm install @varun-ai07/covenant-sdk viem
 *   PRIVATE_KEY=0x... npx tsx typescript-batch.ts
 */
import { CovenantSDKV5 } from "@varun-ai07/covenant-sdk";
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

const privateKey = process.env.PRIVATE_KEY as `0x${string}` | undefined;
if (!privateKey) {
  console.log("Set PRIVATE_KEY: a batch escrows real ETH.");
  process.exit(0);
}

const transport = http(process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org");
const publicClient = createPublicClient({ chain: baseSepolia, transport });
const walletClient = createWalletClient({
  account: privateKeyToAccount(privateKey),
  chain: baseSepolia,
  transport,
});

const sdk = new CovenantSDKV5({ chainId: 84532, publicClient, walletClient });

// Three workers, 0.001 ETH each, all due in a day.
const workers = [
  "0x0000000000000000000000000000000000000001",
  "0x0000000000000000000000000000000000000002",
  "0x0000000000000000000000000000000000000003",
] as `0x${string}`[];
const payments = [parseEther("0.001"), parseEther("0.001"), parseEther("0.001")];
const deadline = BigInt(Math.floor(Date.now() / 1000) + 24 * 60 * 60);
const deadlines = [deadline, deadline, deadline];
const descriptionHashes = workers.map((worker) => keccak256(toBytes(`batch:${worker}`)));
// The aggregation spec is the client's own bytes32 describing how the three
// deliverables combine. Nothing on chain interprets it.
const aggregationSpec = keccak256(toBytes("concat"));

const total = payments.reduce((sum, payment) => sum + payment, 0n);
console.log(`creating a batch of ${workers.length} for ${formatEther(total)} ETH total`);

const txHash = await sdk.createBatch(workers, payments, deadlines, descriptionHashes, aggregationSpec);
await sdk.waitForTransaction(txHash);
console.log(`batch created: ${txHash}`);

const batchId = (await sdk.batchCounter()) - 1n;
const batch = await sdk.getBatch(batchId);
console.log(`batch ${batchId}:`, batch);

// Every leg is submitted by its worker before the client can aggregate.
const aggregateHash = await sdk.aggregateResults(batchId);
await sdk.waitForTransaction(aggregateHash);
console.log(`aggregated: ${aggregateHash}`);
