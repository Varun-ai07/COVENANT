/**
 * corven_router — Multicall Router MCP Tool
 *
 * Batch multiple operations in one transaction. Save gas.
 */
import { z } from "zod";
import { isAddress, parseEther, formatEther, type Address } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { parseContractError, formatStructuredError } from "../lib/formatResponse.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const ROUTER_ABI = loadAbi("COVENANTRouter");

// ─── Input Schemas ───────────────────────────────────────────

const multicallSchema = z.object({
  calls: z
    .array(
      z.object({
        target: z.string().describe("Contract address"),
        data: z.string().describe("Encoded calldata"),
        value: z.string().optional().describe("ETH value to send"),
      })
    )
    .min(1)
    .max(10)
    .describe("Calls to batch (max 10)"),
});

const quickstartSchema = z.object({
  name: z.string().min(1).max(100).describe("Agent name for registration"),
  capabilities: z.array(z.string()).min(1).describe("Capability tags"),
  worker: z.string().describe("Worker address"),
  payment: z.string().describe("Payment in ETH (decimal string)"),
  deadline: z.number().int().positive().describe("Unix timestamp deadline"),
  descriptionHash: z.string().min(1).describe("IPFS CID for task description"),
});

// ─── Tool Registration ───────────────────────────────────────

export function registerRouterTools(server: McpServer): void {
  // ──────────────────────────────────────────────────────────
  // corven_router — action: multicall
  // ──────────────────────────────────────────────────────────
  server.registerTool(
    "corven_router",
    {
      title: "Multicall Router",
      description:
        "Batch multiple contract calls in one transaction via COVENANTRouter on COVENANT.\n" +
        "ACTIONS:\n" +
        "  multicall   — Execute 2-10 contract calls atomically. Each call needs target (address), data (hex calldata), and optional value.\n" +
        "  quickstart  — Register as agent AND create a task in a single transaction. One-shot for fresh wallets. WARNING: on a V5 deployment the router calls the contracts with V1 selectors and the task call reverts; register and create with corven_agent and corven_task instead.\n" +
        "WORKFLOW: Encode your calls, then batch them here. Up to 10 calls per batch.\n" +
        "WHEN TO USE: When you need multiple on-chain state changes to happen atomically, or to save gas on multiple sequential operations.\n\n" +
        "NEXT STEP: After quickstart, wait for worker submission then verify with corven_task({ action: 'verify' })\n\n" +
        "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
        "OUTPUT RULES:\n" +
        "- Present results as clean, readable text. Never show raw JSON.\n" +
        "- On error: Explain in plain language what went wrong and suggest next step.\n" +
        "- Always recommend a logical follow-up action.\n" +
        "- Never show stack traces, technical errors, or raw data.",
      inputSchema: {
        action: z.enum(["multicall", "quickstart"]).describe("Router action"),
        calls: z.array(z.object({
          target: z.string().describe("Contract address"),
          data: z.string().describe("Encoded calldata"),
          value: z.string().optional().describe("ETH value"),
        })).optional().describe("Calls to batch (for multicall)"),
        name: z.string().optional().describe("Agent name (for quickstart)"),
        capabilities: z.array(z.string()).optional().describe("Capability tags (for quickstart)"),
        worker: z.string().optional().describe("Worker address (for quickstart)"),
        payment: z.string().optional().describe("Payment in ETH (for quickstart)"),
        deadline: z.number().optional().describe("Unix timestamp deadline (for quickstart)"),
        descriptionHash: z.string().optional().describe("IPFS CID (for quickstart)"),
        confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
      },
    },
    async (params) => {
      try {
        const { action } = params as { action: string };
        const account = getAccount();
        if (!account) return formatStructuredError("No wallet configured.", "Set up a wallet to perform write operations.", "Set up wallet configuration", false);

        switch (action) {
          case "multicall": {
            const parsed = multicallSchema.safeParse({ calls: params.calls });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for multicall.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide calls as array with target, data, and optional value.",
                true
              );
            }
            const { calls } = parsed.data;
            // COVENANTRouter.multicall reverts WrongTotalValue unless msg.value
            // equals the sum of the calls' own values, so sum in wei.
            const totalValueWei = calls.reduce((sum, c) => sum + parseEther(c.value || "0"), 0n);
            const totalValue = formatEther(totalValueWei);
            if (!params.confirm) {
              return formatReadResult({
                confirmationRequired: true,
                action: "Execute batch of " + calls.length + " contract calls",
                cost: totalValueWei > 0n ? totalValue + " ETH total value" : "Gas only",
                reason: "Atomic execution of multiple contract operations",
                toProceed: "Call corven_router again with confirm: true",
              }, "CONFIRMATION REQUIRED");
            }

            const result = await executeOrPrepare(
              CONTRACTS.COVENANTRouter as Address,
              ROUTER_ABI,
              "multicall",
              [
                calls.map((c) => ({
                  target: c.target as Address,
                  data: c.data as `0x${string}`,
                  value: BigInt(c.value || "0"),
                })),
              ],
              totalValueWei > 0n ? totalValueWei : undefined
            );

            return formatTxResult(result);
          }

          case "quickstart": {
            const parsed = quickstartSchema.safeParse({
              name: params.name,
              capabilities: params.capabilities,
              worker: params.worker,
              payment: params.payment,
              deadline: params.deadline,
              descriptionHash: params.descriptionHash,
            });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for quickstart.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide name, capabilities, worker, payment, deadline, descriptionHash.",
                true
              );
            }
            const { name, capabilities, worker, payment, deadline, descriptionHash } = parsed.data;
            const paymentWei = parseEther(payment);
            // registerAndCreateTask(address agentRegistry, address taskEscrow,
            // string name, string[] capabilities, address worker, uint256
            // payment, uint256 deadline, string descriptionHash). The tool
            // passed six values starting with the name, and BigInt(payment) on
            // a decimal string.
            //
            // The contract then calls the registry and the escrow with V1
            // selectors — register(string,string[]) and
            // createTask(address,uint256,uint256,string) — which the V5
            // contracts do not have. The registry call is ignored when it
            // fails; the task call is not, so this reverts with "task creation
            // failed" against a V5 deployment. That is a contract-side defect,
            // reported rather than worked around here.
            const registry = CONTRACTS.AgentRegistry as Address;
            const escrow = CONTRACTS.TaskEscrow as Address;
            const registrationFee = parseEther("0.001");
            if (!params.confirm) {
              return formatReadResult({
                confirmationRequired: true,
                action: "Register agent AND create task in one transaction",
                cost: `${formatEther(paymentWei)} ETH task payment + ${formatEther(registrationFee)} ETH registration fee`,
                reason: "Registers agent and locks payment in escrow",
                warning:
                  "COVENANTRouter.registerAndCreateTask calls the V5 contracts with V1 function selectors, so on a V5 deployment the task call fails and the whole transaction reverts. Use corven_agent({ action: 'register' }) and corven_task({ action: 'create' }) instead until the router is fixed.",
                toProceed: "Call corven_router again with confirm: true",
              }, "CONFIRMATION REQUIRED");
            }

            const result = await executeOrPrepare(
              CONTRACTS.COVENANTRouter as Address,
              ROUTER_ABI,
              "registerAndCreateTask",
              [registry, escrow, name, capabilities, worker as Address, paymentWei, BigInt(deadline), descriptionHash],
              paymentWei + registrationFee
            );

            return formatTxResult(result);
          }

          default:
            return formatStructuredError(
              `Unknown action: ${action}`,
              "Valid actions: multicall, quickstart",
              "Pass action as 'multicall' or 'quickstart'.",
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
