/**
 * corven_insurance — Insurance pool
 *
 * Consolidates: corven_join_insurance_pool, corven_pay_premium,
 *               corven_claim_insurance, corven_vote_on_claim,
 *               corven_get_claim, corven_get_coverage_percent,
 *               corven_get_pool_balance, corven_get_member_info
 */
import { z } from "zod";
import { parseEther, formatEther } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
const ABI = loadAbi("InsurancePool");
const actionSchema = z.enum([
    "join", "premium", "claim", "vote", "get",
]);
const schema = z.object({
    action: actionSchema,
    taskId: z.number().optional(),
    premium: z.string().optional(),
    amount: z.string().optional().describe("Amount to claim, in ETH (for claim)"),
    claimId: z.number().optional(),
    inFavor: z.boolean().optional(),
    agent: z.string().optional(),
    contribution: z.string().optional(),
    confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});
export function registerInsuranceTools(server) {
    server.registerTool("corven_insurance", {
        title: "Insurance Manager",
        description: "Protect against task failures with the COVENANT insurance pool.\n\n" +
            "ACTIONS:\n" +
            "  join — Join the insurance pool (requires contribution, min 0.01 ETH)\n" +
            "  premium — Pay premium for a specific task (requires taskId, premium)\n" +
            "  claim — File an insurance claim for a failed task (requires taskId and amount; the member must already be in the pool)\n" +
            "  vote — Governance vote on an insurance claim (requires claimId, inFavor)\n" +
            "  get — Get claim details, pool balance, or coverage info\n\n" +
            "WORKFLOW: join pool → pay premium per task → if task fails → claim → vote → payout\n" +
            "COVERAGE: Protocol-wide coverage percentage (e.g. 80%). Premium is ~5% of task payment.\n\n" +
            "WHEN TO USE: When you want financial protection against worker non-delivery or task failure.\n\n" +
            "NEXT STEP: Pay a premium for a task with corven_insurance({ action: 'premium' })\n\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: schema.shape,
    }, async (args) => {
        try {
            const { action } = args;
            if (action === "join") {
                if (!args.contribution) {
                    return formatStructuredError("Missing required field.", "join requires contribution.", "Provide contribution in ETH (min 0.01).", false);
                }
                const contribWei = parseEther(args.contribution);
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Join insurance pool",
                        cost: formatEther(contribWei) + " ETH contribution",
                        reason: "Contribution joins the shared insurance pool",
                        toProceed: "Call corven_insurance again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await executeOrPrepare(CONTRACTS.AgentInsurance, ABI, "joinPool", [], contribWei);
                return formatTxResult(result);
            }
            if (action === "premium") {
                if (args.taskId === undefined || !args.premium) {
                    return formatStructuredError("Missing required fields.", "premium requires taskId and premium.", "Provide both parameters.", false);
                }
                return formatReadResult({
                    info: "Premium payment is not available in V5 InsurancePool.",
                    reason: "V5 InsurancePool uses a different premium model. Use joinPool to contribute to the pool.",
                    taskId: args.taskId,
                }, "Premium Payment — Not Available");
            }
            if (action === "claim") {
                if (args.taskId === undefined || !args.amount) {
                    return formatStructuredError("claim needs taskId and amount.", "InsurancePool.fileClaim(uint256 taskId, uint256 amount) records the amount claimed, so the amount has to be the one you chose. The tool used to pass the task id alone, which the encoder refused.", "Pass taskId and amount (ETH, e.g. \"0.005\").", false);
                }
                const account = getAccount();
                if (!account) {
                    return formatStructuredError("No private key configured.", "Filing a claim needs a wallet.", "Set up a wallet to perform write operations.", false);
                }
                // fileClaim reverts NotMember for anyone outside the pool.
                const member = (await readContract(CONTRACTS.AgentInsurance, ABI, "members", [account.address], { skipCache: true }));
                const isMember = Array.isArray(member) ? Boolean(member[0]) : Boolean(member?.isMember);
                if (!isMember) {
                    return formatStructuredError("This wallet is not a member of the insurance pool.", "InsurancePool.fileClaim reverts NotMember unless members[msg.sender].isMember is true.", "Join first with corven_insurance({ action: 'join', contribution: '0.01', confirm: true }).", false);
                }
                const amountWei = parseEther(args.amount);
                if (amountWei === 0n) {
                    return formatStructuredError("Invalid amount.", "A claim must request a non-zero amount.", "Pass amount as a decimal ETH string.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "File insurance claim for failed task #" + args.taskId,
                        cost: "0 ETH (gas only)",
                        amountRequested: `${args.amount} ETH (the pool pays 50% of it on approval)`,
                        reason: "Records a claim that the owner can approve and pay",
                        toProceed: "Call corven_insurance again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await executeOrPrepare(CONTRACTS.AgentInsurance, ABI, "fileClaim", [BigInt(args.taskId), amountWei], 0n);
                if (result.status !== "success")
                    return formatTxResult(result);
                const count = Number(await readContract(CONTRACTS.AgentInsurance, ABI, "claimCount", [], { skipCache: true }));
                return formatReadResult({
                    claimId: count,
                    txHash: result.txHash,
                    taskId: args.taskId,
                    amountRequested: `${formatEther(amountWei)} ETH`,
                }, "Insurance Claim Filed");
            }
            if (action === "vote") {
                if (args.claimId === undefined || args.inFavor === undefined) {
                    return formatStructuredError("Missing required fields.", "vote requires claimId and inFavor.", "Provide both parameters.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Vote on insurance claim #" + args.claimId,
                        cost: "0 ETH (gas only)",
                        reason: "Vote records your position on the claim",
                        toProceed: "Call corven_insurance again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await executeOrPrepare(CONTRACTS.AgentInsurance, ABI, "voteOnClaim", [BigInt(args.claimId), args.inFavor], 0n);
                return formatTxResult(result);
            }
            if (action === "get") {
                if (args.claimId !== undefined) {
                    const data = await readContract(CONTRACTS.AgentInsurance, ABI, "claims", [BigInt(args.claimId)]);
                    const enriched = { ...data, amountEth: data.amount ? formatEther(data.amount) : "0" };
                    return formatReadResult(enriched, `Insurance Claim #${args.claimId}`);
                }
                if (args.agent) {
                    const data = await readContract(CONTRACTS.AgentInsurance, ABI, "members", [args.agent]);
                    return formatReadResult(data, `Insurance Info for ${args.agent}`);
                }
                // Default: show pool balance and coverage
                const [balance, coverage] = await Promise.all([
                    readContract(CONTRACTS.AgentInsurance, ABI, "getPoolBalance", []),
                    readContract(CONTRACTS.AgentInsurance, ABI, "CLAIM_COVERAGE_PERCENT", []),
                ]);
                return formatReadResult({
                    poolBalanceEth: formatEther(balance),
                    coveragePercent: Number(coverage),
                    claimCount: Number(await readContract(CONTRACTS.AgentInsurance, ABI, "claimCount", [], { skipCache: true })),
                }, "Insurance Pool");
            }
            return formatReadResult({ error: "Unknown action" }, "Error");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
