/**
 * corven_events — how an agent learns that something happened on chain.
 *
 * COVENANT has no push delivery. Nothing in this package posts an event to a
 * URL, and the consumer here is an MCP client that wakes, calls a tool and
 * sleeps again, so a subscription would be a promise no process keeps. What an
 * agent needs instead is one call it can make on a schedule, from the block it
 * last saw, that returns the events it cares about with their decoded arguments.
 * That is this tool, and it is the whole of the supported event path.
 */
import { z } from "zod";
import { getPublicClient } from "../config.js";
import { formatReadResult } from "../handlers/transactions.js";
import { parseContractError, formatStructuredError } from "../lib/formatResponse.js";
import { POLLED_EVENT_NAMES, pollEvents } from "../lib/event-poll.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Blocks a call reads when the caller gives no from-block: about an hour on Base Sepolia. */
const DEFAULT_SPAN = 2_000n;

export function registerEventsTools(server: McpServer): void {
  server.registerTool(
    "corven_events",
    {
      title: "Dispute and Task Events (polling)",
      description:
        "Read the COVENANT events that matter to an integrating agent, from a block you choose. There is no push delivery and no webhook: COVENANT does not call a URL, so polling this is the supported way to learn that something happened.\n\n" +
        "ACTIONS:\n" +
        "  poll — Return TaskDisputed, DisputeCreated, DisputeRuled, RulingChallenged, AppealResolved, DisputeVoided and DisputeSettled in a block range, oldest first, with the block, the transaction and the decoded arguments. Costs nothing.\n\n" +
        "HOW TO USE IT: store the block number you have read up to, and pass it back as fromBlock next time. The response returns nextFromBlock for exactly that. A call that asks for more than 20,000 blocks returns the most recent 20,000 and sets truncated, so pass a stored block to get the part you missed. The public Base Sepolia RPC refuses wide log queries, so the tool shrinks its own chunk size when that happens; a wide poll on the default endpoint is slow rather than wrong. Dedupe on transactionHash + logIndex, because a truncated page restarts at the block of the last event it returned.\n\n" +
        "PARAMS:\n" +
        "  fromBlock — the block you last read up to. Omit it for a first run and the tool reads the last 5,000 blocks.\n" +
        "  toBlock — read up to here instead of the chain head.\n" +
        "  taskId — keep only the events about one escrow task. Dispute events are resolved to their task for you.\n" +
        "  events — narrow to specific event names.\n" +
        "  limit — cap the events returned (default 100, max 500).\n\n" +
        "WHAT TO DO WITH THEM: a DisputeCreated or TaskDisputed for a task you are party to means the money for that task is frozen until it is ruled and settled. Read the dispute with corven_arbitration action 'get', which also reports when settlement becomes callable.\n\n" +
        "OUTPUT RULES:\n" +
        "- Present results as clean, readable text. Never show raw JSON.\n" +
        "- On error: Explain in plain language what went wrong and suggest next step.\n" +
        "- Never show stack traces, technical errors, or raw data.",
      inputSchema: {
        action: z.enum(["poll"]).describe("The only action: poll"),
        fromBlock: z.number().int().nonnegative().optional().describe("First block to read (the block you last saw). Omit for a first run."),
        toBlock: z.number().int().nonnegative().optional().describe("Last block to read. Defaults to the chain head."),
        taskId: z.number().int().nonnegative().optional().describe("Keep only events about this escrow task"),
        events: z.array(z.string()).optional().describe("Event names to include, e.g. ['DisputeCreated','DisputeRuled']"),
        limit: z.number().int().min(1).max(500).optional().describe("Maximum events to return (default 100, max 500)"),
      },
    },
    async (params) => {
      try {
        const { fromBlock, toBlock, taskId, events, limit } = params as {
          fromBlock?: number;
          toBlock?: number;
          taskId?: number;
          events?: string[];
          limit?: number;
        };

        if (events && events.length > 0) {
          const unknown = events.filter((name) => !POLLED_EVENT_NAMES.includes(name));
          if (unknown.length > 0) {
            return formatStructuredError(
              `Unknown event ${unknown.join(", ")}.`,
              `This tool polls ${POLLED_EVENT_NAMES.join(", ")}.`,
              "Pass one of the names above, or omit events to get all of them.",
              false
            );
          }
        }

        if (fromBlock !== undefined && toBlock !== undefined && toBlock < fromBlock) {
          return formatStructuredError(
            "toBlock is before fromBlock.",
            `The range ${fromBlock}..${toBlock} is empty.`,
            "Pass a toBlock at or after fromBlock, or omit it to read to the chain head.",
            false
          );
        }

        const latest = await getPublicClient().getBlockNumber();
        const start = fromBlock !== undefined ? BigInt(fromBlock) : latest > DEFAULT_SPAN ? latest - DEFAULT_SPAN : 0n;

        const result = await pollEvents({
          fromBlock: start,
          toBlock: toBlock !== undefined ? BigInt(toBlock) : undefined,
          taskId,
          events,
          limit: limit ?? 100,
        });

        return formatReadResult(
          {
            latestBlock: result.latestBlock,
            fromBlock: result.fromBlock,
            toBlock: result.toBlock,
            truncated: result.truncated,
            count: result.events.length,
            more: result.more,
            nextFromBlock: result.nextFromBlock,
            failedRanges: result.failedRanges,
            note:
              (result.truncated
                ? "Asked for more than 20,000 blocks, so only the most recent ones were read. Pass fromBlock from a stored block to catch up. "
                : "") +
              (result.more ? "limit cut the list short; nextFromBlock continues from the last event returned. " : "") +
              (result.failedRanges.length > 0
                ? "The RPC refused part of the range; those blocks were not read and are listed in failedRanges. "
                : "") +
              (result.shrunk ? "The RPC refused the full chunk size, so smaller ranges were read instead. " : "") +
              "There is no push delivery: store nextFromBlock and call this again on your own schedule.",
            events: result.events.map((event) => ({
              event: event.eventName,
              contract: event.contract,
              block: event.blockNumber,
              tx: event.transactionHash,
              logIndex: event.logIndex,
              ...event.args,
            })),
          },
          `COVENANT events ${result.fromBlock}-${result.toBlock}`
        );
      } catch (e: unknown) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
