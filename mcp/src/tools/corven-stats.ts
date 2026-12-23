/**
 * corven_stats — Protocol Statistics MCP Tool
 *
 * Protocol health metrics: agent count, task volume, top performers.
 */
import { z } from "zod";
import { formatEther } from "viem";
import { loadAbi, CONTRACTS, getAccount, getPublicClient } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { parseContractError, formatStructuredError } from "../lib/formatResponse.js";
import { loadStore } from "../lib/store.js";
import { pollEvents } from "../lib/event-poll.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const identityAbi = loadAbi("CovenantIdentity");
const escrowAbi = loadAbi("CovenantEscrow");

// ─── Input Schemas ───────────────────────────────────────────

const statsSchema = z.object({});
const leaderboardSchema = z.object({
  limit: z.number().int().min(1).max(50).optional().default(10).describe("Number of top agents (1-50)"),
});

// ─── Tool Registration ───────────────────────────────────────

export function registerStatsTools(server: McpServer): void {
  // ──────────────────────────────────────────────────────────
  // corven_stats — action: stats, leaderboard, recent_events.
  // The webhook actions remain in the schema only to refuse loudly; the event
  // path is corven_events (tools/corven-events.ts).
  // ──────────────────────────────────────────────────────────
  server.registerTool(
    "corven_stats",
    {
      title: "Protocol Statistics",
      description:
        "Get aggregate COVENANT protocol health metrics. Events are not delivered here: poll corven_events.\n" +
        "ACTIONS:\n" +
        "  stats          — Total agents, tasks created, total volume (ETH), and fees collected.\n" +
        "  leaderboard    — Top N agents ranked by reputation (address, name, tasks completed, stake).\n" +
        "  recent_events  — Return the most recent dispute and task events, read from the chain.\n" +
        "  subscribe / unsubscribe / list_hooks — Not supported. COVENANT does not push events to a URL; these fail with a pointer to corven_events.\n" +
        "WORKFLOW: corven_stats stats → corven_stats leaderboard (for top performers).\n" +
        "WHEN TO USE: To assess protocol activity, growth, or discover top agents. For events, call corven_events with action 'poll': there is no push delivery.\n\n" +
        "OUTPUT RULES:\n" +
        "- Present results as clean, readable text. Never show raw JSON.\n" +
        "- On error: Explain in plain language what went wrong and suggest next step.\n" +
        "- Always recommend a logical follow-up action.\n" +
        "- Never show stack traces, technical errors, or raw data.",
      inputSchema: {
        action: z.enum(["stats", "leaderboard", "subscribe", "unsubscribe", "list_hooks", "recent_events"]).describe("Stats or webhook action"),
        limit: z.number().optional().describe("Leaderboard size (1-50, default 10)"),
        url: z.string().optional().describe("Webhook URL (for subscribe)"),
        events: z.array(z.string()).optional().describe("Event types to subscribe to (for subscribe)"),
        hookId: z.string().optional().describe("Webhook ID (for unsubscribe)"),
      },
    },
    async (params) => {
      try {
        const { action } = params as { action: string };

        switch (action) {
          case "stats": {
            const [totalAgents, totalTasks] = await Promise.all([
              readContract(CONTRACTS.AgentRegistry, identityAbi, "totalAgents", []),
              readContract(CONTRACTS.TaskEscrow, escrowAbi, "taskCount", []),
            ]);

            return formatReadResult(
              {
                totalAgents: Number(totalAgents),
                totalTasks: Number(totalTasks),
                // CovenantEscrow and CovenantSettlement take no protocol fee:
                // completeTask pays the worker the full escrowed amount. The
                // only fee in the protocol is TrainingMarketplace's 2.5%, and
                // it is paid to that contract's own feeRecipient.
                protocolFee: "none - the V5 escrow takes no cut",
              },
              "COVENANT Protocol Statistics"
            );
          }

          case "leaderboard": {
            const parsed = leaderboardSchema.safeParse({ limit: params.limit });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide limit as 1-50.",
                true
              );
            }
            const { limit: topN } = parsed.data;

            interface LeaderboardProfile {
              address: string;
              name: string;
              reputation?: number;
              capabilities?: string[];
              lastSeen?: number;
            }
            const agentStore = loadStore<Record<string, LeaderboardProfile>>("agent_profiles", {});
            const allAgents = Object.values(agentStore);
            const sorted = allAgents
              .sort((a, b) => (b.reputation ?? 0) - (a.reputation ?? 0))
              .slice(0, topN);

            return formatReadResult(
              {
                showing: sorted.length,
                total: allAgents.length,
                agents: sorted.map((a, i) => ({
                  rank: i + 1,
                  address: a.address,
                  name: a.name,
                  reputation: a.reputation ?? 0,
                  capabilities: a.capabilities ?? [],
                  lastSeen: a.lastSeen,
                })),
              },
              "COVENANT Agent Leaderboard"
            );
          }

          case "subscribe": {
            // This used to store a webhook record that nothing ever posted to, so a
            // caller was told it had registered a subscription that could not fire.
            // A loud refusal is worth more than a record: it sends the caller to the
            // call that does work.
            return formatStructuredError(
              "Push delivery is not implemented.",
              "COVENANT does not POST events to a URL. Nothing reads the webhook records this action used to write, so a subscription here would never fire.",
              "Call corven_events with action 'poll', passing fromBlock = the block you last read. Store nextFromBlock from the response and poll on your own schedule.",
              false
            );
          }

          case "unsubscribe": {
            return formatStructuredError(
              "Push delivery is not implemented.",
              "There are no webhook subscriptions to remove: COVENANT never posts events to a URL.",
              "Poll corven_events with action 'poll' instead. There is nothing to unsubscribe from.",
              false
            );
          }

          case "list_hooks": {
            return formatStructuredError(
              "Push delivery is not implemented.",
              "No webhook can exist because COVENANT does not post events to a URL.",
              "Poll corven_events with action 'poll' instead.",
              false
            );
          }

          case "recent_events": {
            // Reads the chain rather than the in-process indexer, which was only
            // ever populated when COVENANT_INDEX_EVENTS was set and held nothing in
            // a normal session. A short window keeps the call cheap; an agent that
            // needs to catch up uses corven_events with a stored block.
            const latest = await getPublicClient().getBlockNumber();
            const from = latest > 2_000n ? latest - 2_000n : 0n;
            const result = await pollEvents({ fromBlock: from, limit: 50 });
            return formatReadResult(
              {
                latestBlock: result.latestBlock,
                fromBlock: result.fromBlock,
                toBlock: result.toBlock,
                count: result.events.length,
                nextFromBlock: result.nextFromBlock,
                events: result.events.map((event) => ({
                  event: event.eventName,
                  block: event.blockNumber,
                  tx: event.transactionHash,
                  ...event.args,
                })),
              },
              "Recent On-Chain Events"
            );
          }

          default:
            return formatStructuredError(
              `Unknown action: ${action}`,
              "Valid actions: stats, leaderboard, subscribe, unsubscribe, list_hooks, recent_events",
              "Pass a valid action string.",
              true
            );
        }
      } catch (e: unknown) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
