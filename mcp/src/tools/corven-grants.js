import { z } from "zod";
import { parseEther, formatEther } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
const ABI = loadAbi("GrantProgram");
/** GrantProgram.grants returns a positional tuple; normalise both shapes. */
function asGrant(raw) {
    if (!raw)
        return null;
    if (Array.isArray(raw)) {
        return { applicant: raw[0], amount: raw[1], approved: Boolean(raw[2]), disbursed: Boolean(raw[3]), votesFor: raw[4], votesAgainst: raw[5] };
    }
    return {
        applicant: raw.applicant, amount: raw.amount, approved: Boolean(raw.approved),
        disbursed: Boolean(raw.disbursed), votesFor: raw.votesFor, votesAgainst: raw.votesAgainst,
    };
}
const actionSchema = z.enum(["apply", "vote", "list", "get"]);
const schema = z.object({
    action: actionSchema,
    title: z.string().optional(),
    description: z.string().optional(),
    category: z.string().optional(),
    amount: z.string().optional(),
    grantId: z.number().optional(),
    support: z.boolean().optional(),
    confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});
export function registerGrantTools(server) {
    server.registerTool("corven_grants", {
        title: "Grant Program",
        description: "DAO-funded grants for agent development on COVENANT — apply, vote, and fund.\n\n" +
            "ACTIONS:\n" +
            "  apply — Submit a grant application (requires amount; the contract records the applicant and amount only)\n" +
            "  vote — Vote on a grant application (requires grantId, support)\n" +
            "  list — List grant applications\n" +
            "  get — Get grant details by ID (requires grantId)\n\n" +
            "WORKFLOW: apply → vote → approve → fund\n" +
            "CATEGORIES: ecosystem_growth, research, community, security\n\n" +
            "WHEN TO USE: When you need DAO funding for agent development or ecosystem growth.\n\n" +
            "NEXT STEP: Vote on grants with corven_grants({ action: 'vote' })\n\n" +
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
            if (action === "apply") {
                if (!args.amount) {
                    return formatStructuredError("apply needs amount.", "GrantProgram.applyGrant(uint256 amount) records the amount requested and nothing else, so the amount has to be the one you chose. There is no default.", "Call corven_grants({ action: 'apply', amount: '1', confirm: true }).", false);
                }
                const grantAmount = Number(args.amount);
                if (!Number.isFinite(grantAmount) || grantAmount <= 0) {
                    return formatStructuredError("Amount must be greater than 0 ETH.", "The treasury pays the approved amount, so a zero request is refused by the contract (InvalidAmount).", "Pass amount as a decimal ETH string such as \"1\".", false);
                }
                const amountWei = parseEther(args.amount);
                // applyGrant reverts InvalidAmount when amount > treasury. Read the
                // treasury first so the caller is told what to do instead of getting
                // a bare revert after a transaction.
                const treasury = (await readContract(CONTRACTS.GrantProgram, ABI, "treasury", [], { skipCache: true }));
                if (amountWei > treasury) {
                    return formatStructuredError(`The grant treasury holds ${formatEther(treasury)} ETH, less than the ${args.amount} ETH requested.`, "GrantProgram.applyGrant reverts InvalidAmount when the request exceeds the treasury balance.", "Ask for an amount the treasury can cover, or have the owner fund it with GrantProgram.deposit().", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Submit grant application",
                        cost: "Gas only",
                        amountRequested: `${args.amount} ETH from a treasury of ${formatEther(treasury)} ETH`,
                        reason: "Records the application on chain; approval needs three votes",
                        toProceed: "Call corven_grants again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                // GrantProgram.applyGrant(uint256 amount) takes one argument. The tool
                // passed four (title, description, category, amount), which viem
                // refused to encode, so no application had ever reached the contract.
                const result = await executeOrPrepare(CONTRACTS.GrantProgram, ABI, "applyGrant", [amountWei], 0n);
                if (result.status !== "success")
                    return formatTxResult(result);
                const count = Number(await readContract(CONTRACTS.GrantProgram, ABI, "grantCount", [], { skipCache: true }));
                return formatReadResult({
                    grantId: count,
                    txHash: result.txHash,
                    amountRequested: `${formatEther(amountWei)} ETH`,
                    applicant: getAccount()?.address,
                    note: "GrantProgram stores the applicant and the amount only: title, description and category are not recorded on chain. Approval needs 3 votes in favour.",
                }, "Grant Application Submitted");
            }
            if (action === "vote") {
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Vote on grant #" + args.grantId,
                        cost: "Gas only",
                        reason: args.support ? "Supporting the grant application" : "Opposing the grant application",
                        toProceed: "Call corven_grants again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await executeOrPrepare(CONTRACTS.GrantProgram, ABI, "voteGrant", [BigInt(args.grantId), args.support], 0n);
                return formatTxResult(result);
            }
            if (action === "list") {
                const count = Number(await readContract(CONTRACTS.GrantProgram, ABI, "grantCount", [], { skipCache: true }));
                const grants = [];
                for (let i = 1; i <= count; i++) {
                    const g = asGrant(await readContract(CONTRACTS.GrantProgram, ABI, "grants", [BigInt(i)]));
                    if (!g || /^0x0+$/.test(String(g.applicant)))
                        continue;
                    grants.push({
                        grantId: i,
                        applicant: g.applicant,
                        amount: `${formatEther(g.amount)} ETH`,
                        approved: g.approved,
                        disbursed: g.disbursed,
                        votesFor: Number(g.votesFor),
                        votesAgainst: Number(g.votesAgainst),
                    });
                }
                return formatReadResult({ totalGrants: count, grants }, "Grant Applications");
            }
            if (action === "get") {
                if (args.grantId === undefined) {
                    return formatStructuredError("get needs grantId.", "One application is read at a time.", "Pass grantId, or use action 'list'.", false);
                }
                const data = asGrant(await readContract(CONTRACTS.GrantProgram, ABI, "grants", [BigInt(args.grantId)], { skipCache: true }));
                if (!data || /^0x0+$/.test(String(data.applicant))) {
                    return formatStructuredError(`No grant application with id ${args.grantId}.`, "GrantProgram.grants returns an empty record for an unknown id.", "Use corven_grants({ action: 'list' }) to see the ids that exist.", false);
                }
                return formatReadResult({
                    grantId: args.grantId,
                    applicant: data.applicant,
                    amount: `${formatEther(data.amount)} ETH`,
                    approved: data.approved,
                    disbursed: data.disbursed,
                    votesFor: Number(data.votesFor),
                    votesAgainst: Number(data.votesAgainst),
                }, `Grant #${args.grantId}`);
            }
            return formatReadResult({ error: "Unknown action" }, "Error");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
