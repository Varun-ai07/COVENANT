/**
 * DisputeArbitration MCP Tools
 *
 * file_dispute    — File a dispute on a task
 * cast_vote       — Cast a vote on a dispute
 * get_dispute     — Get dispute details
 * claim_reward    — Claim juror reward (pull-payment)
 * get_dispute_counter — Get total disputes
 */
import { z } from "zod";
import { parseEther, formatEther, keccak256, toBytes } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult, formatError } from "../handlers/transactions.js";
import { parseContractError, formatStructuredError } from "../lib/formatResponse.js";
import { taskId as taskIdSchema, ethAmount } from "../lib/schemaHelpers.js";
import { loadStore, saveStore } from "../lib/store.js";
const ABI = loadAbi("CovenantArbitration");
// Check if DisputeArbitration is deployed (not zero address)
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
function isDisputeDeployed() {
    return CONTRACTS.DisputeArbitration.toLowerCase() !== ZERO_ADDRESS;
}
// The five tools in this file drive the V1 juror-voting DisputeArbitration
// contract. The V5 protocol has no jurors and no vote: a dispute is opened,
// staked, ruled by the arbiter and settled through corven_arbitration. The tools
// stay because deleting them changes the tool count and breaks existing callers,
// so each one says what it is and what replaced it.
const LEGACY_NOTICE = "LEGACY V1 PATH - NOT AVAILABLE ON THE V5 DEPLOYMENT. This tool drives the old juror-voting DisputeArbitration contract; the V5 protocol has no jurors and no vote. ";
const LEGACY_POINTER = "This is the legacy V1 juror-voting path and it does not work against the V5 contracts: use corven_arbitration (actions: create, stake, rule, settle, void, get).";
const LEGACY_UNAVAILABLE = "The legacy V1 DisputeArbitration contract is not deployed on this network, so this juror-voting tool cannot run. " +
    "On V5 the dispute path is corven_arbitration: action 'create' opens the dispute, 'stake' funds your side, " +
    "'rule' records the arbiter's ruling, 'settle' moves the money, 'void' closes one nobody ruled on.";
// Input validation schemas
const fileDisputeSchema = z.object({
    taskId: z.number().int().positive(),
    bond: z.string().regex(/^\d+\.?\d*$/, "Invalid ETH amount")
        .refine(val => parseFloat(val) >= 0.001, { message: "Bond must be at least 0.001 ETH" }),
    // CovenantArbitration.createDispute(uint256 taskId, bytes32 evidenceHash):
    // the arbiter needs something to rule on, so the evidence hash is required
    // rather than invented here.
    evidenceHash: z.string().min(1, "evidenceHash is required"),
});
const castVoteSchema = z.object({
    disputeId: z.number().int().positive(),
    inFavorOfWorker: z.boolean(),
});
export function registerDisputeTools(server) {
    // ──────────────────────────────────────────────────────────────
    // file_dispute
    // ──────────────────────────────────────────────────────────────
    server.registerTool("corven_file_dispute", {
        title: "File Dispute",
        description: LEGACY_NOTICE +
            "On V5 use corven_arbitration({ action: 'create', taskId, evidenceHash }) to open a dispute, then { action: 'stake' } to fund your side.\n\n" +
            "File a formal dispute on a task on COVENANT. Requires a bond in ETH. The dispute will be resolved by juror voting.\n\n" +
            "ACTIONS:\n" +
            "  file — File a dispute (requires taskId, bond of at least 0.001 ETH)\n\n" +
            "USE WHEN: You disagree with a task outcome — either as client (work was substandard) or worker (verification was unfair).\n" +
            "REQUIRES: Task must be in Submitted or Completed status. DisputeArbitration contract must be deployed.\n" +
            "RETURNS: Transaction hash of the dispute filing. Task status transitions to Disputed and payment release is paused.\n" +
            "COMES AFTER: corven_verify_task (if disputing a verification) or corven_submit_work (if client disputes before verifying).\n" +
            "COMES BEFORE: corven_cast_vote (jurors vote on the dispute).\n" +
            "NOTE: Bond is refunded if you win the dispute. Minimum bond is 0.001 ETH.\n\n" +
            "WHEN TO USE: When there is a disagreement about task quality or verification fairness.\n\n" +
            "NEXT STEP: Jurors vote with corven_cast_vote({ action: 'vote' })\n\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: {
            taskId: taskIdSchema,
            bond: ethAmount,
            evidenceHash: z.string().describe("Hash of the evidence the arbiter will rule on (bytes32 hex, or any string to be hashed)"),
            confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
        },
    }, async ({ taskId, bond, evidenceHash, confirm }) => {
        try {
            if (!isDisputeDeployed()) {
                return formatError(new Error(LEGACY_UNAVAILABLE));
            }
            const validation = fileDisputeSchema.safeParse({ taskId, bond, evidenceHash });
            if (!validation.success) {
                return formatError(new Error(`Invalid input: ${validation.error.issues.map(e => e.message).join(", ")}`));
            }
            const account = getAccount();
            if (!account) {
                return formatError(new Error("No private key configured"));
            }
            const bondWei = parseEther(bond);
            if (!confirm) {
                return formatReadResult({
                    confirmationRequired: true,
                    action: "File dispute for task #" + taskId,
                    cost: "0 ETH sent by this call (gas only)",
                    bondNotSent: `${formatEther(bondWei)} ETH was not attached: CovenantArbitration.createDispute is not payable, and staking is a separate call`,
                    reason: "Opens the dispute so an arbiter can rule on the evidence hash. Stake your side afterwards.",
                    toProceed: "Call corven_file_dispute again with confirm: true",
                }, "CONFIRMATION REQUIRED");
            }
            // createDispute takes (taskId, evidenceHash); this used to pass the
            // task id alone, which the encoder refused.
            const evidence = (evidenceHash.startsWith("0x") && evidenceHash.length === 66
                ? evidenceHash
                : keccak256(toBytes(evidenceHash)));
            // createDispute is non-payable: attaching the bond made every filing
            // revert with "non-payable function was called with value". The bond is
            // staked in its own call.
            const result = await executeOrPrepare(CONTRACTS.DisputeArbitration, ABI, "createDispute", [BigInt(taskId), evidence], 0n);
            if (result.status !== "success")
                return formatTxResult(result);
            const count = Number(await readContract(CONTRACTS.DisputeArbitration, ABI, "disputeCount", [], { skipCache: true }));
            return formatReadResult({
                disputeId: count,
                txHash: result.txHash,
                taskId,
                evidenceHash: evidence,
                next: `Stake your side with corven_arbitration({ action: 'stake', disputeId: ${count}, amount: '${formatEther(bondWei)}' }).`,
                bondNotSent: "No ETH was attached to this transaction: staking is a separate call.",
            }, "Dispute Filed");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, `${parsed.fix} ${LEGACY_POINTER}`, parsed.retryable);
        }
    });
    // ──────────────────────────────────────────────────────────────
    // cast_vote
    // ──────────────────────────────────────────────────────────────
    server.registerTool("corven_cast_vote", {
        title: "Cast Vote",
        description: LEGACY_NOTICE +
            "On V5 there is no vote: the arbiter records the outcome with corven_arbitration({ action: 'rule', disputeId, ruling, splitBps }) and { action: 'settle' } moves the money.\n\n" +
            "Cast your vote on a dispute on COVENANT. True = favor worker, False = favor client. Only selected jurors can vote.\n\n" +
            "ACTIONS:\n" +
            "  vote — Cast a vote (requires disputeId, inFavorOfWorker)\n\n" +
            "USE WHEN: You are a selected juror and a dispute requires your vote to reach resolution.\n" +
            "REQUIRES: You must be selected as a juror for this dispute. The dispute must be in the voting period.\n" +
            "RETURNS: Transaction hash of your vote. Vote is recorded on-chain but not revealed until voting ends.\n" +
            "COMES AFTER: corven_file_dispute was called and jurors were assigned.\n" +
            "COMES BEFORE: corven_get_dispute to check resolution after voting period ends.\n" +
            "NOTE: Voting is commit-reveal — your vote choice is hidden until the voting period closes.\n\n" +
            "WHEN TO USE: When you are a juror called to resolve a dispute.\n\n" +
            "NEXT STEP: Check dispute outcome with corven_get_dispute({ action: 'get' })\n\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: {
            disputeId: z.number().describe("Numeric dispute ID returned by corven_file_dispute"),
            inFavorOfWorker: z.boolean().describe("True to vote for worker, false for client"),
            confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
        },
    }, async ({ disputeId, inFavorOfWorker, confirm }) => {
        try {
            if (!isDisputeDeployed()) {
                return formatError(new Error(LEGACY_UNAVAILABLE));
            }
            const validation = castVoteSchema.safeParse({ disputeId, inFavorOfWorker });
            if (!validation.success) {
                return formatError(new Error(`Invalid input: ${validation.error.issues.map(e => e.message).join(", ")}`));
            }
            const account = getAccount();
            if (!account) {
                return formatError(new Error("No private key configured"));
            }
            // This called submitRuling, which does not exist on CovenantArbitration:
            // V5 has no jurors and no vote. Refuse with the replacement instead of
            // encoding a function that is not in the ABI.
            return formatStructuredError("Casting a juror vote is not part of the V5 protocol.", "CovenantArbitration has no submitRuling or castVote function: one arbiter rules each dispute, and the ruling is recorded by the arbiter.", `Record the outcome with corven_arbitration({ action: 'rule', disputeId: ${disputeId}, ruling: 1 }) and then { action: 'settle', disputeId: ${disputeId} }.`, false);
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, `${parsed.fix} ${LEGACY_POINTER}`, parsed.retryable);
        }
    });
    // ──────────────────────────────────────────────────────────────
    // get_dispute
    // ──────────────────────────────────────────────────────────────
    server.registerTool("corven_get_dispute", {
        title: "Get Dispute",
        description: LEGACY_NOTICE +
            "On V5 read the live record with corven_arbitration({ action: 'get', disputeId }) or { action: 'split_bps' } / { action: 'void_window' }.\n\n" +
            "Get dispute details by ID on COVENANT, or total dispute count if no ID provided.\n\n" +
            "ACTIONS:\n" +
            "  get — Get dispute details (requires disputeId) or total count (omit disputeId)\n\n" +
            "USE WHEN: You need to check the status, votes, or resolution of a dispute.\n" +
            "REQUIRES: DisputeArbitration contract must be deployed.\n" +
            "RETURNS: Dispute details including client, worker, jurors, bond, resolution status, and voting deadline. If no ID provided, returns total dispute count.\n" +
            "COMES AFTER: corven_file_dispute created the dispute.\n" +
            "COMES BEFORE: corven_cast_vote (if voting is still open) or corven_pay_claim (if dispute affects insurance).\n" +
            "NOTE: Omit disputeId to get the total number of disputes.\n\n" +
            "WHEN TO USE: When you need to check on the status of an existing dispute.\n\n" +
            "NEXT STEP: If unresolved, vote with corven_cast_vote({ action: 'vote' })\n\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: {
            disputeId: z.number().optional().describe("Dispute ID. Omit to get total dispute count."),
        },
    }, async ({ disputeId }) => {
        try {
            if (!isDisputeDeployed()) {
                return formatError(new Error(LEGACY_UNAVAILABLE));
            }
            if (disputeId === undefined) {
                const count = await readContract(CONTRACTS.DisputeArbitration, ABI, "disputeCount", []);
                return formatReadResult({ disputeCount: Number(count) }, "Total Disputes");
            }
            const data = await readContract(CONTRACTS.DisputeArbitration, ABI, "getDispute", [BigInt(disputeId)]);
            const evidenceStore = loadStore("dispute_evidence", {});
            const disputeEvidence = evidenceStore[String(disputeId)] || [];
            const enriched = {
                taskId: data.taskId,
                client: data.client,
                worker: data.worker,
                disputeBondEth: formatEther(data.disputeBond),
                jurors: data.jurors,
                resolved: data.resolved,
                workerWins: data.workerWins,
                createdAt: data.createdAt,
                votingEndsAt: data.votingEndsAt,
                evidenceCount: disputeEvidence.length,
                evidence: disputeEvidence,
            };
            return formatReadResult(enriched, `Dispute #${disputeId}`);
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, `${parsed.fix} ${LEGACY_POINTER}`, parsed.retryable);
        }
    });
    // ──────────────────────────────────────────────────────────────
    // claim_reward
    // ──────────────────────────────────────────────────────────────
    server.registerTool("corven_claim_reward", {
        title: "Claim Juror Reward",
        description: LEGACY_NOTICE +
            "V5 pays no juror rewards. A dispute's stakes go back through corven_arbitration({ action: 'settle', disputeId }).\n\n" +
            "Claim your accumulated juror rewards from resolved disputes on COVENANT.\n\n" +
            "ACTIONS:\n" +
            "  claim — Claim juror rewards (no parameters needed)\n\n" +
            "USE WHEN: You are a juror who voted on a dispute and want to collect your reward.\n" +
            "HOW IT WORKS: After a dispute is resolved, juror rewards are credited to your address. " +
            "Call this tool to withdraw them to your wallet.\n" +
            "REQUIRES: You must have unclaimed rewards from previous dispute resolutions.\n" +
            "RETURNS: Amount of ETH claimed.\n\n" +
            "WHEN TO USE: After voting on a dispute that has been resolved.\n\n" +
            "NEXT STEP: Check your balance with corven_agent({ action: 'get' })\n\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: {},
    }, async () => {
        try {
            if (!isDisputeDeployed()) {
                return formatError(new Error(LEGACY_UNAVAILABLE));
            }
            return formatReadResult({
                info: "Juror reward claiming is not available in V5 CovenantArbitration.",
                reason: "V5 uses a different reward distribution model. Rewards are handled through settleDispute.",
            }, "Claim Reward — Not Available");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, `${parsed.fix} ${LEGACY_POINTER}`, parsed.retryable);
        }
    });
    // ──────────────────────────────────────────────────────────────
    // evidence — attach evidence to a dispute
    // ──────────────────────────────────────────────────────────────
    server.registerTool("corven_dispute_evidence", {
        title: "Dispute Evidence",
        description: LEGACY_NOTICE +
            "Nothing here reaches the chain: evidence is kept in this agent's local store, so a counterparty never sees it. On V5 the evidence hash is supplied when the dispute is opened, corven_arbitration({ action: 'create', taskId, evidenceHash }).\n\n" +
            "Attach evidence to a dispute or list evidence for a dispute on COVENANT.\n\n" +
            "ACTIONS:\n" +
            "  evidence — Attach evidence (requires disputeId, evidenceHash, description, type)\n" +
            "  evidence_list — List all evidence for a dispute (requires disputeId)\n\n" +
            "USE WHEN: Submitting supporting documents, expert opinions, or rebuttals for a dispute.\n" +
            "REQUIRES: disputeId, evidenceHash (IPFS CID), description, type (support|rebuttal|expert).\n" +
            "RETURNS: Confirmation of evidence submission or list of evidence items.\n\n" +
            "NEXT STEP: File dispute with corven_file_dispute or vote with corven_cast_vote\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: {
            action: z.enum(["evidence", "evidence_list"]).describe("Evidence action"),
            disputeId: z.number().int().positive().describe("Dispute ID"),
            evidenceHash: z.string().optional().describe("IPFS CID of the evidence"),
            description: z.string().optional().describe("Description of the evidence"),
            type: z.enum(["support", "rebuttal", "expert"]).optional().describe("Evidence type"),
        },
    }, async (params) => {
        try {
            const { action, disputeId, evidenceHash, description, type } = params;
            if (action === "evidence") {
                if (!evidenceHash || !description || !type) {
                    return formatStructuredError("Missing required fields.", "evidence requires evidenceHash, description, and type.", "Provide all three parameters.", false);
                }
                const account = getAccount();
                const evidenceStore = loadStore("dispute_evidence", {});
                const key = String(disputeId);
                if (!evidenceStore[key])
                    evidenceStore[key] = [];
                const item = {
                    evidenceHash,
                    description,
                    submittedBy: account?.address || "unknown",
                    timestamp: Date.now(),
                    type,
                };
                evidenceStore[key].push(item);
                saveStore("dispute_evidence", evidenceStore);
                return formatReadResult({
                    disputeId,
                    evidenceHash,
                    type,
                    description,
                    submittedBy: item.submittedBy,
                    timestamp: new Date(item.timestamp).toISOString(),
                }, `Evidence Attached to Dispute #${disputeId}`);
            }
            if (action === "evidence_list") {
                const evidenceStore = loadStore("dispute_evidence", {});
                const items = evidenceStore[String(disputeId)] || [];
                return formatReadResult({
                    disputeId,
                    totalEvidence: items.length,
                    evidence: items.map(e => ({
                        evidenceHash: e.evidenceHash,
                        description: e.description,
                        submittedBy: e.submittedBy,
                        timestamp: new Date(e.timestamp).toISOString(),
                        type: e.type,
                    })),
                }, `Evidence for Dispute #${disputeId}`);
            }
            return formatStructuredError("Unknown action.", "Valid actions: evidence, evidence_list.", "Pass a valid action.", false);
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, `${parsed.fix} ${LEGACY_POINTER}`, parsed.retryable);
        }
    });
}
