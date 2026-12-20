/**
 * Contract event listener — subscribes to the five V5 contracts on Base Sepolia
 * using viem's watchContractEvent. Logs events to stdout with timestamps.
 *
 * Event names are the V5 ones, not the V2 names this service was written
 * against: V5 renamed DisputeFiled to DisputeCreated, dropped StakeSlashed and
 * TaskRecorded from the identity contract, and reshaped AgentRegistered from
 * (agent, did, timestamp) to (agent, stake).
 *
 * Usage:
 *   tsx src/event-listener.ts                          # all events, live
 *   tsx src/event-listener.ts --filter TaskCompleted   # only TaskCompleted
 *   tsx src/event-listener.ts --from-block 42000000    # backfill, then live
 */

import { createPublicClient, decodeEventLog, http, formatEther } from "viem";
import { baseSepolia } from "viem/chains";
import {
  CONTRACTS,
  RPC_URL,
  ts,
} from "./config.js";
import {
  agentRegistryAbi,
  taskEscrowAbi,
  receiptVerifierAbi,
  insurancePoolAbi,
  disputeResolutionAbi,
} from "./abis.js";

// ---------------------------------------------------------------------------
// CLI parsing
// ---------------------------------------------------------------------------

/** `--from-block N` backfills from N; `--once` exits after the backfill. */
function parseBackfill(): { fromBlock: bigint | null; once: boolean } {
  const idx = process.argv.indexOf("--from-block");
  const raw = idx === -1 ? null : process.argv[idx + 1];
  return {
    fromBlock: raw ? BigInt(raw) : null,
    once: process.argv.includes("--once"),
  };
}

function parseFilters(): Set<string> | null {
  const idx = process.argv.indexOf("--filter");
  if (idx === -1 || !process.argv[idx + 1]) return null;
  return new Set(process.argv[idx + 1]!.split(",").map((s) => s.trim()));
}

// ---------------------------------------------------------------------------
// Event formatter
// ---------------------------------------------------------------------------

function formatEvent(contract: string, eventName: string, args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    const val = typeof v === "bigint" ? `${v} (${formatEther(v)} ETH)` : String(v);
    parts.push(`${k}=${val}`);
  }
  return `[${ts()}] [${contract}] ${eventName} { ${parts.join(", ")} }`;
}

// ---------------------------------------------------------------------------
// Watcher registration
// ---------------------------------------------------------------------------

type WatchConfig = {
  name: string;
  address: `0x${string}`;
  abi: readonly unknown[];
  events: string[];
};

const watches: WatchConfig[] = [
  {
    name: "AgentRegistry",
    address: CONTRACTS.AgentRegistry,
    abi: agentRegistryAbi,
    events: [
      "AgentRegistered",
      "ReputationUpdated",
      "AgentDeactivated",
      "StakeIncreased",
      "StakeWithdrawn",
      "CapabilityGranted",
      "CapabilityRevoked",
    ],
  },
  {
    name: "TaskEscrow",
    address: CONTRACTS.TaskEscrow,
    abi: taskEscrowAbi,
    events: [
      "TaskCreated",
      "TaskFunded",
      "TaskSubmitted",
      "TaskCompleted",
      "TaskFailed",
      "TaskDisputed",
      "TaskSettled",
      "RefundIssued",
      "VerdictSubmitted",
      "TaskClaimedByWorker",
    ],
  },
  {
    name: "ReceiptVerifier",
    address: CONTRACTS.ReceiptVerifier,
    abi: receiptVerifierAbi,
    events: ["AttestationIssued", "AttestationRevoked", "IssuerRegistered", "SchemaRegistered"],
  },
  {
    name: "InsurancePool",
    address: CONTRACTS.InsurancePool,
    abi: insurancePoolAbi,
    events: ["MemberJoined", "PremiumPaid", "ClaimFiled", "ClaimApproved", "ClaimPaid"],
  },
  {
    name: "DisputeResolution",
    address: CONTRACTS.DisputeResolution,
    abi: disputeResolutionAbi,
    events: ["DisputeCreated", "DisputeStaked", "DisputeRuled", "DisputeSettled", "DisputeVoided"],
  },
];

/**
 * viem's watcher is generic over the ABI. Each watch here pairs a contract with
 * its own ABI at runtime, so the call is typed at this boundary and the decoded
 * args are read as `unknown` fields.
 */
type WatchContractEvent = (options: {
  address: `0x${string}`;
  abi: unknown;
  eventName: string;
  onLogs: (logs: unknown[]) => void;
  onError: (error: unknown) => void;
}) => () => void;

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const filters = parseFilters();
  const client = createPublicClient({
    chain: baseSepolia,
    transport: http(RPC_URL),
  });

  const { fromBlock, once } = parseBackfill();

  console.log(`[${ts()}] COVENANT Event Listener — Base Sepolia`);
  console.log(`[${ts()}] RPC: ${RPC_URL}`);
  if (filters) console.log(`[${ts()}] Filtering: ${[...filters].join(", ")}`);
  console.log("─".repeat(80));

  // Backfill first. Two constraints shape this: a public RPC refuses a getLogs
  // range wider than a few hundred blocks, and a monitor that cannot read the
  // past cannot tell a quiet period from a broken subscription. So it walks the
  // range in small chunks, one unfiltered getLogs per chunk per contract, and
  // decodes each log against that contract's ABI. A log that does not decode is
  // counted and reported rather than silently dropped.
  if (fromBlock !== null) {
    const head = await client.getBlockNumber();
    const CHUNK = 200n;
    const PARALLEL = 6;
    let seen = 0;
    let undecoded = 0;
    for (const watch of watches) {
      const ranges: Array<[bigint, bigint]> = [];
      for (let start = fromBlock; start <= head; start += CHUNK) {
        const end = start + CHUNK - 1n > head ? head : start + CHUNK - 1n;
        ranges.push([start, end]);
      }
      for (let i = 0; i < ranges.length; i += PARALLEL) {
        const batch = ranges.slice(i, i + PARALLEL);
        const results = await Promise.all(
          batch.map(([from, to]) => client.getLogs({ address: watch.address, fromBlock: from, toBlock: to }))
        );
        for (const logs of results) {
          for (const log of logs) {
            let decoded: { eventName: string; args: Record<string, unknown> } | null = null;
            try {
              const parsed = decodeEventLog({
                abi: watch.abi as never,
                data: log.data,
                topics: log.topics,
              }) as unknown as { eventName: string; args: Record<string, unknown> };
              decoded = { eventName: parsed.eventName, args: parsed.args };
            } catch {
              undecoded++;
              continue;
            }
            if (filters && !filters.has(decoded.eventName)) continue;
            if (!watch.events.includes(decoded.eventName)) continue;
            console.log(
              formatEvent(watch.name, decoded.eventName, {
                ...decoded.args,
                tx: log.transactionHash,
                block: String(log.blockNumber),
              })
            );
            seen++;
          }
        }
      }
    }
    console.log(
      `[${ts()}] Backfilled ${seen} event(s) from block ${fromBlock} to ${head}` +
        (undecoded ? `; ${undecoded} log(s) did not decode against the ABI` : "")
    );
    if (once) return;
  }

  const watchEvent = (client as unknown as { watchContractEvent: WatchContractEvent })
    .watchContractEvent.bind(client);
  const unwatchers: Array<() => void> = [];

  for (const watch of watches) {
    for (const eventName of watch.events) {
      if (filters && !filters.has(eventName)) continue;

      const unwatch = watchEvent({
        address: watch.address,
        abi: watch.abi,
        eventName: eventName,
        onLogs(logs: unknown[]) {
          for (const log of logs) {
            const args = (log as { args?: Record<string, unknown> }).args ?? {};
            console.log(formatEvent(watch.name, eventName, args));
          }
        },
        onError(error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          console.error(`[${ts()}] [${watch.name}] ERROR on ${eventName}:`, detail);
        },
      });

      unwatchers.push(unwatch);
    }
  }

  const activeWatchers = unwatchers.length;

  console.log(`[${ts()}] Watching ${activeWatchers} event types across ${watches.length} contracts`);
  console.log(`[${ts()}] Press Ctrl+C to stop\n`);

  // Keep process alive
  process.on("SIGINT", () => {
    console.log(`\n[${ts()}] Shutting down event listener...`);
    for (const unwatch of unwatchers) unwatch();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error(`[${ts()}] Fatal:`, err);
  process.exit(1);
});
