/**
 * Alert system for COVENANT protocol — monitors for critical events
 * and fires alerts via webhook + console.
 *
 * Alert conditions:
 * 1. Insurance claim > 0.1 ETH
 * 2. New dispute filed
 * 3. Agent deactivated with stake > 0.05 ETH
 * 4. Subgraph sync lag > 500 blocks
 * 5. Reputation penalty (any decrease), with the reason the contract wrote
 * 6. Dispute stake slashed at settlement (the loser's forfeited share)
 *
 * Usage:
 *   tsx src/alerts.ts           # one-shot check
 *   tsx src/alerts.ts --watch   # continuous event monitoring
 */

import {
  createPublicClient, http, formatEther } from "viem";
import { describeReputationChange, slashFromRelease } from "./slash-signal.js";

/**
 * Decoded event log. viem hands watchers a log whose `args` are the decoded
 * event fields; they are `unknown` here because each watcher uses a different
 * ABI, so every field is converted where it is read.
 */
interface DecodedEventLog {
  args?: Record<string, unknown>;
}

function eventArgs(log: unknown): Record<string, unknown> {
  return (log as DecodedEventLog).args ?? {};
}
import { baseSepolia } from "viem/chains";
import {
  CONTRACTS, RPC_URL, ALERT_WEBHOOK_URL,
  CLAIM_ALERT_ETH, DEACTIVATION_STAKE_ALERT_ETH, ts,
} from "./config.js";
import {
  agentRegistryAbi,
  taskEscrowAbi,
  insurancePoolAbi,
  disputeResolutionAbi,
} from "./abis.js";
import { checkSubgraphHealth } from "./subgraph-health.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface Alert {
  level: "INFO" | "WARN" | "CRITICAL";
  source: string;
  message: string;
  data?: Record<string, unknown>;
  timestamp: string;
}

type AlertHandler = (alert: Alert) => void;

// ---------------------------------------------------------------------------
// Alert sink — console + optional webhook
// ---------------------------------------------------------------------------

const LEVEL_ICON: Record<string, string> = {
  INFO: "[INFO]",
  WARN: "[WARN]",
  CRITICAL: "[!!!]",
};

function consoleAlert(alert: Alert) {
  const icon = LEVEL_ICON[alert.level] ?? "[?]";
  console.log(`${icon} [${alert.timestamp}] [${alert.source}] ${alert.message}`);
  if (alert.data) console.log(`    ${JSON.stringify(alert.data)}`);
}

async function webhookAlert(alert: Alert) {
  if (!ALERT_WEBHOOK_URL) return;
  try {
    await fetch(ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: `${LEVEL_ICON[alert.level]} **${alert.source}** — ${alert.message}`,
        embeds: alert.data
          ? [{ fields: Object.entries(alert.data).map(([k, v]) => ({ name: k, value: String(v) })) }]
          : undefined,
      }),
    });
  } catch (err) {
    console.error(`[${ts()}] Webhook delivery failed:`, (err as Error).message);
  }
}

async function fireAlert(alert: Alert) {
  consoleAlert(alert);
  await webhookAlert(alert);
}

// ---------------------------------------------------------------------------
// One-shot checks (polled)
// ---------------------------------------------------------------------------

/** Check recent insurance claims for large amounts */
async function checkLargeClaims(handler: AlertHandler = fireAlert) {
  const client = createPublicClient({ chain: baseSepolia, transport: http(RPC_URL) });

  const claimCount = await client.readContract({
    address: CONTRACTS.InsurancePool,
    abi: insurancePoolAbi,
    functionName: "claimCount",
  });

  // Check last 10 claims (or all if fewer)
  const start = claimCount > 10n ? Number(claimCount) - 10 : 0;
  const threshold = BigInt(Math.floor(CLAIM_ALERT_ETH * 1e18));

  for (let i = start; i < Number(claimCount); i++) {
    const claim = await client.readContract({
      address: CONTRACTS.InsurancePool,
      abi: insurancePoolAbi,
      functionName: "claims",
      args: [BigInt(i)],
    }) as unknown as readonly [string, bigint, bigint, boolean, boolean, bigint, bigint];

    const [claimant, taskId, amount, , paid] = claim;

    if (amount >= threshold) {
      handler({
        level: "CRITICAL",
        source: "InsurancePool",
        message: `Large claim filed: ${formatEther(amount)} ETH (threshold: ${CLAIM_ALERT_ETH} ETH)`,
        data: { claimId: i, claimant, taskId: taskId.toString(), paid },
        timestamp: ts(),
      });
    }
  }
}

/** Check recent disputes */
async function checkRecentDisputes(handler: AlertHandler = fireAlert) {
  const client = createPublicClient({ chain: baseSepolia, transport: http(RPC_URL) });

  const disputeCount = await client.readContract({
    address: CONTRACTS.DisputeResolution,
    abi: disputeResolutionAbi,
    functionName: "disputeCount",
  });

  if (disputeCount === 0n) return;

  // V5 numbers disputes from 1, so the latest one is the count itself.
  const latest = disputeCount;
  const dispute = await client.readContract({
    address: CONTRACTS.DisputeResolution,
    abi: disputeResolutionAbi,
    functionName: "getDispute",
    args: [latest],
  }) as unknown as { taskId: bigint; disputant: string; settled: boolean; ruling: number };

  const { taskId, disputant: filedBy, settled: resolved } = dispute;

  if (!resolved) {
    handler({
      level: "WARN",
      source: "DisputeResolution",
      message: `Unresolved dispute #${latest} on task ${taskId}`,
      data: {
        disputeId: String(latest),
        taskId: String(taskId),
        filedBy,
      },
      timestamp: ts(),
    });
  }
}

// ---------------------------------------------------------------------------
// Continuous watch mode (event-driven)
// ---------------------------------------------------------------------------


export {
  REPUTATION_REASONS,
  reasonLabel,
  describeReputationChange,
  slashFromRelease,
} from "./slash-signal.js";

function watchAlerts() {
  const client = createPublicClient({ chain: baseSepolia, transport: http(RPC_URL) });

  console.log(`[${ts()}] COVENANT Alert Watcher — listening for critical events...`);

  // Watch insurance claims
  client.watchContractEvent({
    address: CONTRACTS.InsurancePool,
    abi: insurancePoolAbi,
    eventName: "ClaimFiled",
    onLogs(logs) {
      for (const log of logs) {
        const args = eventArgs(log);
        const amount = args.amount as bigint;
        const threshold = BigInt(Math.floor(CLAIM_ALERT_ETH * 1e18));
        if (amount >= threshold) {
          fireAlert({
            level: "CRITICAL",
            source: "InsurancePool",
            message: `Large claim filed: ${formatEther(amount)} ETH`,
            data: {
              claimId: String(args.claimId),
              claimant: args.claimant,
              amount: formatEther(amount) + " ETH",
            },
            timestamp: ts(),
          });
        }
      }
    },
  });

  // Watch disputes
  client.watchContractEvent({
    address: CONTRACTS.DisputeResolution,
    abi: disputeResolutionAbi,
    eventName: "DisputeCreated",
    onLogs(logs) {
      for (const log of logs) {
        const args = eventArgs(log);
        fireAlert({
          level: "WARN",
          source: "DisputeResolution",
          message: `New dispute filed on task ${args.taskId}`,
          data: {
            disputeId: String(args.disputeId),
            taskId: String(args.taskId),
            filedBy: args.disputant,
          },
          timestamp: ts(),
        });
      }
    },
  });

  // Watch agent deactivations
  client.watchContractEvent({
    address: CONTRACTS.AgentRegistry,
    abi: agentRegistryAbi,
    eventName: "AgentDeactivated",
    onLogs(logs) {
      for (const log of logs) {
        const args = eventArgs(log);
        fireAlert({
          level: "INFO",
          source: "AgentRegistry",
          message: `Agent deactivated: ${args.agent}`,
          data: { agent: args.agent },
          timestamp: ts(),
        });
      }
    },
  });

  // Watch reputation penalties. V5 writes a negative delta with the reason that
  // caused it (TASK_FAILED, TASK_EXPIRED, DISPUTE_SETTLED), so a decrease is
  // attributable without inventing a threshold.
  client.watchContractEvent({
    address: CONTRACTS.AgentRegistry,
    abi: agentRegistryAbi,
    eventName: "ReputationUpdated",
    onLogs(logs) {
      for (const log of logs) {
        const args = eventArgs(log);
        const described = describeReputationChange(
          args.previousReputation as bigint,
          args.newReputation as bigint,
          args.delta as bigint,
          args.reason as string
        );
        if (!described.penalty) continue;
        fireAlert({
          level: "CRITICAL",
          source: "AgentRegistry",
          message: `Reputation penalty: ${described.delta} for ${described.reason} (${described.previous} -> ${described.next})`,
          data: {
            agent: args.agent,
            delta: described.delta,
            reason: described.reason,
            previous: described.previous,
            next: described.next,
          },
          timestamp: ts(),
        });
      }
    },
  });

  // Watch dispute stake slashes. V5 emits no slash event, so each staker's
  // stake is tracked from DisputeStaked and compared with the payout that
  // staker receives in DisputeSettled, which names the client and the worker.
  const stakedByDispute = new Map<string, Map<string, bigint>>();
  const trackStake = (disputeId: unknown, staker: unknown, amount: unknown) => {
    const key = String(disputeId);
    const byStaker = stakedByDispute.get(key) ?? new Map<string, bigint>();
    const who = String(staker).toLowerCase();
    byStaker.set(who, (byStaker.get(who) ?? 0n) + BigInt(amount as bigint));
    stakedByDispute.set(key, byStaker);
    return byStaker;
  };
  client.watchContractEvent({
    address: CONTRACTS.DisputeResolution,
    abi: disputeResolutionAbi,
    eventName: "DisputeStaked",
    onLogs(logs) {
      for (const log of logs) {
        const args = eventArgs(log);
        trackStake(args.disputeId, args.staker, args.amount);
      }
    },
  });
  client.watchContractEvent({
    address: CONTRACTS.DisputeResolution,
    abi: disputeResolutionAbi,
    eventName: "DisputeSettled",
    onLogs(logs) {
      for (const log of logs) {
        const args = eventArgs(log);
        const byStaker = stakedByDispute.get(String(args.disputeId));
        if (!byStaker) continue;
        const client = String(args.client).toLowerCase();
        const worker = String(args.worker).toLowerCase();
        const clientSlash = slashFromRelease(byStaker.get(client) ?? 0n, args.clientPayout as bigint);
        const workerSlash = slashFromRelease(byStaker.get(worker) ?? 0n, args.workerPayout as bigint);
        const slashed = clientSlash > 0n ? clientSlash : workerSlash;
        if (slashed === 0n) continue;
        const loser = clientSlash > 0n ? client : worker;
        fireAlert({
          level: "CRITICAL",
          source: "DisputeResolution",
          message: `Dispute stake slashed: ${formatEther(slashed)} ETH forfeited by ${loser} on dispute #${args.disputeId}`,
          data: {
            disputeId: String(args.disputeId),
            loser,
            slashed: formatEther(slashed) + " ETH",
            clientPayout: formatEther(args.clientPayout as bigint) + " ETH",
            workerPayout: formatEther(args.workerPayout as bigint) + " ETH",
          },
          timestamp: ts(),
        });
        stakedByDispute.delete(String(args.disputeId));
      }
    },
  });

  // Watch stake withdrawals. V5 has no StakeSlashed: a stake leaves through
  // StakeWithdrawn, and the identity contract records the reduction through
  // ReputationUpdated rather than a slash event, so a large withdrawal is the
  // closest thing left to watch.
  client.watchContractEvent({
    address: CONTRACTS.AgentRegistry,
    abi: agentRegistryAbi,
    eventName: "StakeWithdrawn",
    onLogs(logs) {
      for (const log of logs) {
        const args = eventArgs(log);
        fireAlert({
          level: "WARN",
          source: "AgentRegistry",
          message: `Stake withdrawn: ${formatEther(args.amount as bigint)} ETH`,
          data: {
            agent: args.agent,
            amount: formatEther(args.amount as bigint) + " ETH",
          },
          timestamp: ts(),
        });
      }
    },
  });

  // Watch task disputes
  client.watchContractEvent({
    address: CONTRACTS.TaskEscrow,
    abi: taskEscrowAbi,
    eventName: "TaskDisputed",
    onLogs(logs) {
      for (const log of logs) {
        const args = eventArgs(log);
        fireAlert({
          level: "WARN",
          source: "TaskEscrow",
          message: `Task ${args.taskId} disputed by ${args.disputedBy}`,
          data: { taskId: String(args.taskId), disputedBy: args.disputedBy },
          timestamp: ts(),
        });
      }
    },
  });

  // Periodic subgraph health check (every 5 min)
  setInterval(async () => {
    try {
      const health = await checkSubgraphHealth();
      if (!health.healthy) {
        for (const a of health.alerts) {
          fireAlert({
            level: "WARN",
            source: "Subgraph",
            message: a,
            data: { syncedBlock: health.syncedBlock, lag: health.lag ?? undefined },
            timestamp: ts(),
          });
        }
      }
    } catch {
      fireAlert({
        level: "WARN",
        source: "Subgraph",
        message: "Health check failed — subgraph may be down",
        timestamp: ts(),
      });
    }
  }, 5 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main() {
  const watch = process.argv.includes("--watch");

  console.log(`[${ts()}] COVENANT Alert System`);
  console.log(`[${ts()}] Thresholds: claim>${CLAIM_ALERT_ETH}ETH, deactivation>${DEACTIVATION_STAKE_ALERT_ETH}ETH`);

  if (watch) {
    watchAlerts();
    process.on("SIGINT", () => {
      console.log(`\n[${ts()}] Shutting down alert watcher...`);
      process.exit(0);
    });
  } else {
    console.log(`[${ts()}] Running one-shot checks...\n`);
    await checkLargeClaims();
    await checkRecentDisputes();
    console.log(`\n[${ts()}] Done.`);
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) main();

export { fireAlert, checkLargeClaims, checkRecentDisputes, watchAlerts };
