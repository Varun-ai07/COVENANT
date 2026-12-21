/**
 * corven_multi — Multi-Token Escrow MCP Tool
 *
 * ERC-20 token escrow. Pay with USDC, DAI, USDT instead of ETH.
 */
import { z } from "zod";
import { parseUnits, formatUnits, isAddress, parseAbi, type Address } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { TASK_STATUS } from "../types.js";
import { parseContractError, formatStructuredError } from "../lib/formatResponse.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const ABI = loadAbi("MultiTokenEscrow");

/**
 * submitWork is on the deployed MultiTokenEscrow but not in the bundled ABI
 * JSON, which was generated before it was added; calling it through that
 * manifest fails with "Function not found on ABI".
 */
const SUBMIT_ABI = parseAbi(["function submitWork(uint256 taskId)"]);

const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

// Known token addresses (Base Sepolia)
const KNOWN_TOKENS: Record<string, { symbol: string; decimals: number }> = {
  "0x036CbD53842c5426634e7929541eC2318f3dCF7e": { symbol: "USDC", decimals: 6 },
  "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb": { symbol: "DAI", decimals: 18 },
  "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2": { symbol: "USDT", decimals: 6 },
};

function getMultiTokenAddress(): Address {
  const addr = CONTRACTS.MultiTokenEscrow;
  if (!addr || addr === "0x0000000000000000000000000000000000000000") {
    throw new Error("MultiTokenEscrow not deployed. Set MULTI_TOKEN_ESCROW env var.");
  }
  return addr;
}

// ─── Input Schemas ───────────────────────────────────────────

const createSchema = z.object({
  worker: z.string().describe("Worker address"),
  payment: z.string().describe("Token amount (e.g. '100.50')"),
  deadline: z.number().int().positive().describe("Unix timestamp deadline"),
  descriptionHash: z.string().optional().describe("IPFS CID. Not accepted: createTaskERC20 has no description parameter."),
  tokenAddress: z.string().describe("ERC-20 token address"),
  decimals: z.number().int().min(0).max(18).optional().describe("Ignored unless the token does not report decimals(): the tool reads decimals() from the token itself."),
});

const submitSchema = z.object({
  taskId: z.number().int().positive().describe("Task ID"),
  deliverableHash: z.string().describe("IPFS CID of deliverable"),
});

const verifySchema = z.object({
  taskId: z.number().int().positive().describe("Task ID"),
  success: z.boolean().describe("true=approve, false=reject"),
});

const getSchema = z.object({
  taskId: z.number().int().positive().describe("Task ID"),
});

const tokensSchema = z.object({
  tokenAddress: z.string().optional().describe("Specific token to check (omit for all)"),
});

// ─── Tool Registration ───────────────────────────────────────

export function registerMultiTools(server: McpServer): void {
  // ──────────────────────────────────────────────────────────
  // corven_multi — action: create
  // ──────────────────────────────────────────────────────────
  server.registerTool(
    "corven_multi",
    {
      title: "Multi-Token Escrow",
      description:
        "ERC-20 token escrow for task payments on COVENANT — pay with USDC, DAI, USDT instead of ETH.\n" +
        "ACTIONS:\n" +
        "  create  — Create and fund a task with ERC-20 tokens. Requires prior ERC-20 approve() to MultiTokenEscrow.\n" +
        "  submit  — Worker submits deliverable hash for an ERC-20 funded task.\n" +
        "  verify  — Client verifies and releases ERC-20 payment (or rejects and refunds).\n" +
        "  get     — Get task details from MultiTokenEscrow.\n" +
        "  tokens  — List accepted ERC-20 tokens or check if a specific token is accepted.\n" +
        "WORKFLOW: ERC-20 approve() → corven_multi create → [worker does work] → corven_multi submit → corven_multi verify.\n" +
        "WHEN TO USE: When you want to pay for tasks with stablecoins (USDC/DAI/USDT) instead of ETH.\n\n" +
        "NEXT STEP: After creation, wait for worker submission then verify with corven_multi({ action: 'verify' })\n\n" +
        "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
        "OUTPUT RULES:\n" +
        "- Present results as clean, readable text. Never show raw JSON.\n" +
        "- On error: Explain in plain language what went wrong and suggest next step.\n" +
        "- Always recommend a logical follow-up action.\n" +
        "- Never show stack traces, technical errors, or raw data.",
      inputSchema: {
        action: z.enum(["create", "submit", "verify", "get", "tokens"]).describe("Multi-token action"),
        worker: z.string().optional().describe("Worker address (for create)"),
        payment: z.string().optional().describe("Token amount (for create)"),
        deadline: z.number().optional().describe("Unix timestamp (for create)"),
        descriptionHash: z.string().optional().describe("IPFS CID (for create)"),
        tokenAddress: z.string().optional().describe("Token address (for create/tokens)"),
        decimals: z.number().optional().describe("Token decimals (for create, default 18)"),
        taskId: z.number().optional().describe("Task ID (for submit/verify/get)"),
        deliverableHash: z.string().optional().describe("IPFS CID (for submit)"),
        success: z.boolean().optional().describe("Approve or reject (for verify)"),
        confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
      },
    },
    async (params) => {
      try {
        const { action } = params as { action: string };
        const contractAddress = getMultiTokenAddress();

        switch (action) {
          case "create": {
            const parsed = createSchema.safeParse({
              worker: params.worker,
              payment: params.payment,
              deadline: params.deadline,
              descriptionHash: params.descriptionHash,
              tokenAddress: params.tokenAddress,
              decimals: params.decimals,
            });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for create.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide worker, payment, deadline, descriptionHash, tokenAddress.",
                true
              );
            }
            const { worker, payment, deadline, tokenAddress } = parsed.data;
            const tokenInfo = KNOWN_TOKENS[tokenAddress];
            if (parsed.data.descriptionHash) {
              // The schema used to require a CID that createTaskERC20 has no
              // parameter for, so the task was created with no description while
              // the caller believed the CID had been recorded.
              return formatStructuredError(
                "This escrow cannot store a description.",
                "MultiTokenEscrow.createTaskERC20(worker, token, amount, deadline) takes no descriptionHash, so a CID supplied here would be silently dropped and the task would carry no description.",
                "Create the task without descriptionHash and record the CID elsewhere, or use corven_task (ETH escrow) which stores it.",
                false
              );
            }

            // The amount is priced in base units, so the decimals have to come
            // from the token rather than from the caller: a wrong value shifted
            // the amount by orders of magnitude and the confirmation repeated the
            // caller's own string, so it was invisible at approval time.
            let decimals: number | undefined = tokenInfo?.decimals;
            if (decimals === undefined) {
              try {
                const onChainDecimals = (await readContract(
                  tokenAddress as Address, ERC20_ABI as any, "decimals", [], { skipCache: true }
                )) as number;
                decimals = Number(onChainDecimals);
              } catch {
                // Leave it undefined: the caller's decimals are not trusted.
              }
            }
            if (decimals === undefined || !Number.isInteger(decimals)) {
              return formatStructuredError(
                `Could not read how many decimals ${tokenInfo?.symbol || tokenAddress} uses.`,
                "The amount is priced in base units, so an assumed decimal count would move the wrong amount.",
                "Pass decimals explicitly, or use a token whose decimals() can be read.",
                false
              );
            }
            if (parsed.data.decimals !== undefined && parsed.data.decimals !== decimals) {
              return formatStructuredError(
                `The token uses ${decimals} decimals, not ${parsed.data.decimals}.`,
                `Pricing ${payment} with ${parsed.data.decimals} decimals would escrow the wrong amount of ${tokenInfo?.symbol || tokenAddress}.`,
                `Retry without decimals, or with decimals: ${decimals}.`,
                false
              );
            }
            const paymentWei = parseUnits(payment, decimals);
            const account = getAccount();
            if (!account) {
              return formatStructuredError("No private key configured.", "Creating an escrow task needs a wallet.", "Set up a wallet to perform write operations.", false);
            }

            // MultiTokenEscrow.createTaskERC20 pulls the tokens with
            // safeTransferFrom, so the token has to be accepted, the wallet has
            // to hold the amount and it has to have approved this contract.
            // Each of those was a raw revert after the transaction.
            const accepted = Boolean(
              await readContract(contractAddress, ABI, "acceptedTokens", [tokenAddress as Address], { skipCache: true })
            );
            if (!accepted) {
              return formatStructuredError(
                `This deployment does not accept ${tokenInfo?.symbol || tokenAddress} as payment.`,
                "MultiTokenEscrow.createTaskERC20 reverts TokenNotAccepted unless acceptedTokens[token] is true.",
                "Have the contract owner call setAcceptedToken(token, true), or pay in ETH with corven_task.",
                false
              );
            }
            const balance = (await readContract(tokenAddress as Address, ERC20_ABI as any, "balanceOf", [account.address], { skipCache: true })) as bigint;
            if (balance < paymentWei) {
              return formatStructuredError(
                `The wallet holds ${formatUnits(balance, decimals)} ${tokenInfo?.symbol || "tokens"}, less than the ${payment} requested.`,
                "The escrow transfers the tokens from your wallet, so it must hold them.",
                "Fund the wallet with the token first.",
                false
              );
            }
            const allowance = (await readContract(tokenAddress as Address, ERC20_ABI as any, "allowance", [account.address, contractAddress], { skipCache: true })) as bigint;
            if (allowance < paymentWei) {
              return formatStructuredError(
                `The escrow is not approved to move ${payment} ${tokenInfo?.symbol || "tokens"}.`,
                `MultiTokenEscrow needs an ERC-20 allowance of at least the amount; the current allowance is ${formatUnits(allowance, decimals)}.`,
                `Approve this contract on the token (approve(${contractAddress}, amount)) and retry.`,
                false
              );
            }
            if (!params.confirm) {
              return formatReadResult({
                confirmationRequired: true,
                action: "Create ERC-20 escrow task",
                cost: `${formatUnits(paymentWei, decimals)} ${tokenInfo?.symbol || tokenAddress} (${paymentWei.toString()} base units at ${decimals} decimals)`,
                reason: "Payment locked in MultiTokenEscrow for worker",
                toProceed: "Call corven_multi again with confirm: true",
              }, "CONFIRMATION REQUIRED");
            }

            // createTaskERC20(address worker, address token, uint256 amount,
            // uint256 deadline). The tool passed worker, amount, deadline,
            // descriptionHash and token, so the encoder had five values for
            // four parameters and the call never left the process.
            const countBefore = BigInt(await readContract(contractAddress, ABI, "taskCount", [], { skipCache: true }));
            const result = await executeOrPrepare(
              contractAddress,
              ABI,
              "createTaskERC20",
              [worker as Address, tokenAddress as Address, paymentWei, BigInt(deadline)]
            );
            const txResult = result as any;
            if (txResult?.status !== "success") {
              return formatTxResult(result);
            }
            // taskCount is the task id: createTaskERC20 returns it but a sent
            // transaction does not, so it is read back rather than guessed.
            const countAfter = BigInt(await readContract(contractAddress, ABI, "taskCount", [], { skipCache: true }));
            const taskId = countAfter > countBefore ? Number(countAfter) : null;
            return formatReadResult(
              {
                taskId,
                amount: `${formatUnits(paymentWei, decimals)} ${tokenInfo?.symbol || tokenAddress}`,
                baseUnits: paymentWei.toString(),
                worker,
                txHash: txResult.txHash,
                note: taskId === null
                  ? "The transaction succeeded but taskCount did not advance, so the task id could not be read back."
                  : "The worker calls corven_multi({ action: 'submit', taskId: " + taskId + " }) when the work is done.",
              },
              taskId === null ? "ERC-20 Escrow Created — Task ID Unreadable" : `ERC-20 Escrow Task #${taskId} Created`
            );
          }

          case "submit": {
            const parsed = submitSchema.safeParse({
              taskId: params.taskId,
              deliverableHash: params.deliverableHash,
            });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for submit.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide taskId and deliverableHash.",
                true
              );
            }
            const { taskId } = parsed.data;
            if (!params.confirm) {
              return formatReadResult({
                confirmationRequired: true,
                action: `Mark escrow task #${taskId} as submitted`,
                cost: "No cost — no tokens move",
                reason:
                  "verifyTask only releases or refunds a task in status Submitted, and submitWork is the only function that sets it. " +
                  "Without this step a funded task could never be paid or refunded.",
                toProceed: "Call corven_multi again with confirm: true",
              }, "CONFIRMATION REQUIRED");
            }
            const result = await executeOrPrepare(
              contractAddress,
              SUBMIT_ABI as any,
              "submitWork",
              [BigInt(taskId)]
            );
            return formatTxResult(result);
          }

          case "verify": {
            const parsed = verifySchema.safeParse({
              taskId: params.taskId,
              success: params.success,
            });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for verify.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide taskId and success (boolean).",
                true
              );
            }
            const { taskId, success } = parsed.data;
            if (!params.confirm) {
              return formatReadResult({
                confirmationRequired: true,
                action: success ? "Approve and release payment for task #" + taskId : "Reject task #" + taskId,
                cost: success ? "ERC-20 payment released to worker" : "No cost (payment refunded)",
                reason: success ? "Approving releases escrowed tokens" : "Rejection refunds tokens to client",
                toProceed: "Call corven_multi again with confirm: true",
              }, "CONFIRMATION REQUIRED");
            }

            const result = await executeOrPrepare(
              contractAddress,
              ABI,
              "verifyTask",
              [BigInt(taskId), success]
            );

            return formatTxResult(result);
          }

          case "get": {
            const parsed = getSchema.safeParse({ taskId: params.taskId });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for get.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide taskId.",
                true
              );
            }
            return formatReadResult({
              info: "Task retrieval is not available in V5 MultiTokenEscrow.",
              reason: "MultiTokenEscrow keeps tasks in a private mapping and exposes no getter, so the tool cannot read one back. The id to use is the taskCount value returned when the task was created.",
              taskId: params.taskId,
            }, "Get Task — Not Available");
          }

          case "tokens": {
            const parsed = tokensSchema.safeParse({ tokenAddress: params.tokenAddress });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for tokens.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide optional tokenAddress.",
                true
              );
            }
            const { tokenAddress } = parsed.data;

            if (tokenAddress) {
              if (!isAddress(tokenAddress as Address)) {
                return formatStructuredError("Invalid token address.", "Must be a valid 42-char address.", "Check the token address format.", true);
              }
              const accepted = await readContract(contractAddress, ABI, "acceptedTokens", [tokenAddress as Address], { skipCache: true });
              const known = KNOWN_TOKENS[tokenAddress];
              return formatReadResult(
                {
                  tokenAddress,
                  symbol: known?.symbol || "Unknown",
                  isAccepted: accepted,
                },
                `Token Check: ${known?.symbol || tokenAddress}`
              );
            }

            // Check all common tokens
            const results: Record<string, { symbol: string; isAccepted: boolean }> = {};
            for (const [addr, info] of Object.entries(KNOWN_TOKENS)) {
              const accepted = await readContract(contractAddress, ABI, "acceptedTokens", [addr as Address]);
              results[addr] = { symbol: info.symbol, isAccepted: !!accepted };
            }
            return formatReadResult(results, "Accepted ERC-20 Tokens");
          }

          default:
            return formatStructuredError(
              `Unknown action: ${action}`,
              "Valid actions: create, submit, verify, get, tokens",
              "Pass action as one of: create, submit, verify, get, tokens.",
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
