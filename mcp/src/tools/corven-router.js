/**
 * corven_router — Multicall Router MCP Tool
 *
 * Batch multiple operations in one transaction. Save gas.
 */
import { z } from "zod";
import { parseEther, formatEther } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { parseContractError, formatStructuredError } from "../lib/formatResponse.js";
const ROUTER_ABI = loadAbi("COVENANTRouter");
// ─── Input Schemas ───────────────────────────────────────────
const multicallSchema = z.object({
    calls: z
        .array(z.object({
        target: z.string().describe("Contract address"),
        data: z.string().describe("Encoded calldata"),
        value: z.string().optional().describe("ETH value to send"),
    }))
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
export function registerRouterTools(server) {
    // ──────────────────────────────────────────────────────────
    // corven_router — action: multicall
    // ──────────────────────────────────────────────────────────
    server.registerTool("corven_router", {
        title: "Multicall Router",
        description: "Batch multiple contract calls in one transaction via COVENANTRouter on COVENANT.\n" +
            "ACTIONS:\n" +
            "  multicall   — Execute 2-10 contract calls atomically. Each call needs target (address), data (hex calldata), and optional value.\n" +
            "  quickstart  — NOT AVAILABLE on this deployment: it calls the V5 contracts with V1 selectors, and no V5 router is deployed to fix that. Use corven_agent({ action: 'register' }) and corven_task({ action: 'create' }).\n" +
            "WORKFLOW: Encode your calls, then batch them here. Up to 10 calls per batch.\n" +
            "WHEN TO USE: When you need multiple on-chain state changes to happen atomically, or to save gas on multiple sequential operations.\n\n" +
            "NEXT STEP: For a single call, use the tool that owns it. For several, encode them here and send one multicall.\n\n" +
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
    }, async (params) => {
        try {
            const { action } = params;
            const account = getAccount();
            if (!account)
                return formatStructuredError("No wallet configured.", "Set up a wallet to perform write operations.", "Set up wallet configuration", false);
            switch (action) {
                case "multicall": {
                    const parsed = multicallSchema.safeParse({ calls: params.calls });
                    if (!parsed.success) {
                        return formatStructuredError("Invalid input for multicall.", parsed.error.issues.map((e) => e.message).join("; "), "Provide calls as array with target, data, and optional value.", true);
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
                    const result = await executeOrPrepare(CONTRACTS.COVENANTRouter, ROUTER_ABI, "multicall", [
                        calls.map((c) => ({
                            target: c.target,
                            data: c.data,
                            value: BigInt(c.value || "0"),
                        })),
                    ], totalValueWei > 0n ? totalValueWei : undefined);
                    return formatTxResult(result);
                }
                case "quickstart": {
                    // The June router's registerAndCreateTask calls the registry and the
                    // escrow with V1 selectors - register(string,string[]) and
                    // createTask(address,uint256,uint256,string) - which the V5
                    // contracts do not have. No V5 router is deployed, so there is
                    // nothing to point this at and the transaction can only revert.
                    // Say so instead of building it.
                    return formatReadResult({
                        info: "Quickstart is not available on this deployment.",
                        reason: "COVENANTRouter.registerAndCreateTask calls the V5 contracts with V1 function selectors, so the task call reverts, and no V5 router is deployed. Multicall on the same router works and is unchanged.",
                        instead: "corven_agent({ action: 'register' }) then corven_task({ action: 'create' }) - two transactions, same result.",
                    }, "Quickstart — Not Available");
                }
                default:
                    return formatStructuredError(`Unknown action: ${action}`, "Valid actions: multicall, quickstart", "Pass action as 'multicall' or 'quickstart'.", true);
            }
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
