import { z } from "zod";
import { keccak256, toBytes, encodePacked } from "viem";
import { loadAbi, CONTRACTS, getAccount, getPublicClient } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
const ABI = loadAbi("CovenantGovernance");
const actionSchema = z.enum(["create", "vote", "list", "get"]);
const schema = z.object({
    action: actionSchema,
    title: z.string().optional(),
    description: z.string().optional(),
    proposalType: z.string().optional(),
    proposalId: z.number().optional(),
    support: z.boolean().optional(),
    target: z.string().optional().describe("Address the proposal would call when executed (required for create)"),
    callData: z.string().optional().describe("Hex calldata for that call (default 0x, a plain value transfer of 0)"),
    votingPeriod: z.number().optional().describe("Seconds the vote stays open (default 7 days; the contract allows 1-30 days)"),
    weight: z.number().optional().describe("Votes to cast (default 1)"),
    confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});
export function registerGovernTools(server) {
    server.registerTool("corven_govern", {
        title: "Governance DAO",
        description: "Protocol governance on COVENANT — create proposals, vote, and shape the future.\n\n" +
            "ACTIONS:\n" +
            "  create — Create a governance proposal (requires title, description, target; optional callData, votingPeriod)\n" +
            "  vote — Vote on a proposal (requires proposalId, support, and the guardian wallet: votes only count with the guardian's signature)\n" +
            "  list — List governance proposals\n" +
            "  get — Get proposal details by ID (requires proposalId)\n\n" +
            "WORKFLOW: create → vote → execute\n" +
            "TYPES: parameter_change, feature_addition, treasury_spend, emergency_action\n" +
            "NOTE: Votes are recorded on chain by CovenantGovernance and only count when signed by the configured guardian.\n\n" +
            "WHEN TO USE: When you want to propose or vote on protocol changes.\n\n" +
            "NEXT STEP: Vote on proposals with corven_govern({ action: 'vote' })\n\n" +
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
            if (action === "create") {
                if (!args.title || args.title.trim() === "") {
                    return formatReadResult({ error: "Title is required and must be non-empty" }, "Error");
                }
                if (!args.description || args.description.trim() === "") {
                    return formatReadResult({ error: "Description is required and must be non-empty" }, "Error");
                }
                const validTypes = ["parameter_change", "feature_addition", "treasury_spend", "emergency_action"];
                if (!args.proposalType || !validTypes.includes(args.proposalType)) {
                    return formatReadResult({ error: "proposalType must be one of: " + validTypes.join(", ") }, "Error");
                }
                if (!args.target) {
                    return formatStructuredError("create needs target.", "CovenantGovernance.propose(target, callData, descriptionHash, votingPeriod) records a call to execute, so it needs the address that call would hit. The tool used to pass the title, the description and the proposal type in its place, which is not what the contract takes.", "Pass target as the contract address the proposal would call, for example the escrow or the registry.", false);
                }
                if (!/^0x[0-9a-fA-F]{40}$/.test(args.target)) {
                    return formatStructuredError("Invalid target address.", "target must be a 42-character 0x address.", "Pass the full address.", false);
                }
                const callData = (args.callData || "0x");
                if (!/^0x([0-9a-fA-F]{2})*$/.test(callData)) {
                    return formatStructuredError("Invalid callData.", "callData must be 0x-prefixed hex bytes.", 'Pass calldata such as "0x" for a plain call.', false);
                }
                const DAY = 86400;
                const votingPeriod = args.votingPeriod ?? 7 * DAY;
                if (!Number.isInteger(votingPeriod) || votingPeriod < DAY || votingPeriod > 30 * DAY) {
                    return formatStructuredError("Invalid votingPeriod.", "CovenantGovernance allows a voting period between 1 and 30 days.", `Pass seconds between ${DAY} and ${30 * DAY}.`, false);
                }
                const descriptionHash = keccak256(toBytes(`${args.title}|${args.description}`));
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Create governance proposal",
                        cost: "Gas only",
                        title: args.title,
                        target: args.target,
                        callData,
                        votingPeriodDays: votingPeriod / DAY,
                        descriptionHash,
                        reason: "Records a proposal that would call target with callData if it passes",
                        toProceed: "Call corven_govern again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                // CovenantGovernance.propose(address target, bytes callData,
                // bytes32 descriptionHash, uint32 votingPeriod) — four arguments, of
                // which the tool passed three strings.
                const result = await executeOrPrepare(CONTRACTS.CovenantGovernance, ABI, "propose", [args.target, callData, descriptionHash, votingPeriod], 0n);
                if (result.status !== "success")
                    return formatTxResult(result);
                const count = Number(await readContract(CONTRACTS.CovenantGovernance, ABI, "proposalCount", [], { skipCache: true }));
                return formatReadResult({
                    proposalId: count,
                    txHash: result.txHash,
                    title: args.title,
                    target: args.target,
                    descriptionHash,
                    votingPeriodDays: votingPeriod / DAY,
                    note: "CovenantGovernance stores the target, calldata, description hash and window; title, description text and proposalType are not recorded on chain.",
                }, "Proposal Created");
            }
            if (action === "vote") {
                if (args.proposalId === undefined || args.support === undefined) {
                    return formatStructuredError("vote needs proposalId and support.", "A vote names one proposal and one direction.", "Pass proposalId and support (true to support).", false);
                }
                const gov = CONTRACTS.CovenantGovernance;
                const account = getAccount();
                if (!account) {
                    return formatStructuredError("No private key configured.", "Voting needs a wallet to sign with.", "Set up a wallet to perform write operations.", false);
                }
                // submitVotes only accepts votes carrying a guardian signature, so a
                // wallet that is not the guardian can never vote. Say that instead of
                // signing a signature the contract will reject.
                const guardian = (await readContract(gov, ABI, "guardian", [], { skipCache: true }));
                if (guardian.toLowerCase() !== account.address.toLowerCase()) {
                    return formatStructuredError("This wallet is not the governance guardian.", `CovenantGovernance.submitVotes requires a signature from the guardian (${guardian}); it reverts InvalidGuardianSignature for anyone else. This wallet is ${account.address}.`, "Votes are cast by the guardian: pass the guardian's key as PRIVATE_KEY to vote from this server, or relay the vote from the guardian.", false);
                }
                const proposal = (await readContract(gov, ABI, "getProposal", [BigInt(args.proposalId)], { skipCache: true }));
                const status = Number(proposal?.status ?? 0);
                if (status !== 1) {
                    return formatStructuredError(`Proposal #${args.proposalId} is not open for voting.`, `CovenantGovernance only accepts votes while a proposal is Active (status 1); this one is status ${status}.`, "Use corven_govern({ action: 'get', proposalId }) to see its state.", false);
                }
                const weight = BigInt(args.weight ?? 1);
                if (weight <= 0n) {
                    return formatStructuredError("Invalid weight.", "A vote must carry at least one vote.", "Pass weight as a positive integer.", false);
                }
                const forVotes = args.support ? weight : 0n;
                const againstVotes = args.support ? 0n : weight;
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Vote on proposal #" + args.proposalId,
                        cost: "Gas only",
                        direction: args.support ? "for" : "against",
                        weight: weight.toString(),
                        reason: args.support ? "Supporting the proposal" : "Opposing the proposal",
                        toProceed: "Call corven_govern again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                // The guardian signature is over
                // keccak256(abi.encodePacked(proposalId, forVotes, againstVotes, chainId, governance))
                // signed as an EIP-191 personal message.
                const chainId = BigInt(await getPublicClient().getChainId());
                const messageHash = keccak256(encodePacked(["uint256", "uint256", "uint256", "uint256", "address"], [BigInt(args.proposalId), forVotes, againstVotes, chainId, gov]));
                const walletClient = (await import("../config.js")).getWalletClient();
                if (!walletClient) {
                    return formatStructuredError("No wallet client.", "Voting needs a wallet to sign with.", "Set up a wallet to perform write operations.", false);
                }
                const guardianSignature = await walletClient.signMessage({
                    account: account.address,
                    message: { raw: messageHash },
                });
                // CovenantGovernance.submitVotes(proposalId, forVotes, againstVotes,
                // guardianSignature) — four arguments; the tool passed two.
                const result = await executeOrPrepare(gov, ABI, "submitVotes", [BigInt(args.proposalId), forVotes, againstVotes, guardianSignature], 0n);
                return formatTxResult(result);
            }
            if (action === "list") {
                const count = await readContract(CONTRACTS.CovenantGovernance, ABI, "proposalCount", [], { skipCache: true });
                return formatReadResult({ totalProposals: Number(count) }, "Governance Proposals");
            }
            if (action === "get") {
                if (args.proposalId === undefined) {
                    return formatStructuredError("get needs proposalId.", "One proposal is read at a time.", "Pass proposalId, or use action 'list'.", false);
                }
                const data = (await readContract(CONTRACTS.CovenantGovernance, ABI, "getProposal", [BigInt(args.proposalId)]));
                if (!data || /^0x0+$/.test(String(data.proposer))) {
                    return formatStructuredError(`No proposal with id ${args.proposalId}.`, "CovenantGovernance.getProposal returns an empty record for an unknown id.", "Use corven_govern({ action: 'list' }) to see the ids that exist.", false);
                }
                const statuses = ["None", "Active", "Defeated", "Executed", "Vetoed"];
                return formatReadResult({
                    proposalId: args.proposalId,
                    proposer: data.proposer,
                    target: data.target,
                    descriptionHash: data.descriptionHash,
                    callData: data.callData,
                    status: statuses[Number(data.status)] ?? String(data.status),
                    votesFor: Number(data.votesFor),
                    votesAgainst: Number(data.votesAgainst),
                    votingEndsAt: Number(data.votingEnd),
                }, `Proposal #${args.proposalId}`);
            }
            return formatReadResult({ error: "Unknown action" }, "Error");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
