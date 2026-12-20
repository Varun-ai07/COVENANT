/**
 * corven_market — Market operations via CovenantSDK
 */
import { z } from "zod";
import { parseEther, formatEther, isAddress, type Address, keccak256, toBytes } from "viem";
import { getSDK, getPublicClient } from "../config.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import type { TxResult } from "../types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

async function waitAndFormat(hash: `0x${string}`): Promise<TxResult> {
  const client = getPublicClient();
  const receipt = await client.waitForTransactionReceipt({ hash });
  return { status: "success", txHash: hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
}

const schema = z.object({
  action: z.enum(["post", "bid", "select", "cancel", "get", "list"]),
  taskId: z.number().optional(),
  worker: z.string().optional(),
  maxPayment: z.string().optional(),
  descriptionHash: z.string().optional(),
  confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});

export function registerMarketTools(server: McpServer): void {
  server.registerTool(
    "corven_market",
    {
      title: "Market Manager",
      description:
        "Open marketplace for competitive task bidding on COVENANT.\n\n" +
        "ACTIONS:\n" +
        "  post — Post a task to the marketplace. REQUIRES worker, maxPayment and descriptionHash: there is no default amount, because a default would escrow money the caller never offered. Locks maxPayment in escrow for that worker; the V5 escrow has no open bidding, so bid/select only point at corven_task.\n" +
        "  bid — Worker submits a bid with price and proposal\n" +
        "  select — Client selects winning bidder\n" +
        "  cancel — Cancel an open task\n" +
        "  get — Get open task details with all bids\n" +
        "  list — List open tasks\n\n" +
        "WORKFLOW: post → workers bid → select winner → task starts\n\n" +
        "WHEN TO USE: When you want workers to compete and bid on your task.\n\n" +
        "NEXT STEP: Wait for bids, then select a winner with corven_market({ action: 'select' })\n\n" +
        "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
        "OUTPUT RULES:\n" +
        "- Present results as clean, readable text. Never show raw JSON.\n" +
        "- On error: Explain in plain language what went wrong and suggest next step.\n" +
        "- Always recommend a logical follow-up action.\n" +
        "- Never show stack traces, technical errors, or raw data.",
      inputSchema: schema.shape,
    },
    async (args) => {
      try {
        const sdk = getSDK();
        const { action } = args;

        if (action === "post") {
          const missing = (["worker", "maxPayment", "descriptionHash"] as const).filter(
            (field) => args[field] === undefined || args[field] === ""
          );
          if (missing.length > 0) {
            return formatStructuredError(
              `post needs ${missing.join(", ")}.`,
              "market.post escrows maxPayment, so it has to be the amount you chose. The tool used to post 0.05 ETH when none was given.",
              `Call corven_market({ action: 'post', maxPayment: '0.05', descriptionHash: '<ipfs cid>', confirm: true }). Missing now: ${missing.join(", ")}.`,
              false
            );
          }
          if (args.worker && !isAddress(args.worker)) {
            return formatStructuredError(
              "Invalid worker address.",
              "worker must be a 42-character 0x address, or omitted to post the task open.",
              "Pass the worker's full address.",
              false
            );
          }
          const maxPayNum = Number(args.maxPayment);
          if (!Number.isFinite(maxPayNum) || maxPayNum <= 0 || maxPayNum > 100) {
            return formatStructuredError(
              "Invalid maxPayment.",
              "maxPayment must be a decimal ETH string greater than 0 and at most 100.",
              'Pass maxPayment as a decimal string such as "0.05".',
              false
            );
          }
          const payment = parseEther(args.maxPayment!);
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Post open task to marketplace",
              cost: formatEther(payment) + " ETH",
              reason: "Maximum payment locked in escrow for winning bidder",
              toProceed: "Call corven_market again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const deadline = Math.floor(Date.now() / 1000) + 86400;
          const metaHash = keccak256(toBytes(args.descriptionHash!));
          // The V5 escrow records the worker at creation and rejects a value on
          // a zero-worker task (Overpayment), so posting with no worker could
          // never have funded anything. Require the worker the escrow needs.
          const hash = await sdk.createTask(args.worker as Address, payment, deadline, metaHash);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "bid") {
          return formatReadResult({ info: "V5 uses direct task assignment. Use corven_task create with a specific worker." }, "Info");
        }

        if (action === "select") {
          return formatReadResult({ info: "V5 uses direct task assignment at creation time." }, "Info");
        }

        if (action === "get") {
          return formatReadResult({
            taskId: args.taskId,
            note: "Use corven_task({ action: 'get', taskId: X }) for task details",
          }, "Open Task");
        }

        if (action === "list") {
          return formatReadResult({ note: "Use corven_task({ action: 'list' }) to see all tasks" }, "Marketplace");
        }

        return formatReadResult({ error: "Unknown action" }, "Error");
      } catch (e) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
