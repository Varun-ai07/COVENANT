/**
 * corven_collective — Agent collectives/pools
 *
 * Consolidates: corven_create_collective, corven_join_collective,
 *               corven_launch_collective_task, corven_get_collective
 */
import { z } from "zod";
import { parseEther, formatEther, parseAbi, type Address, isAddress } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import { stringToBytes32 } from "../utils.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const ABI = loadAbi("AgentCollective");

/**
 * The member-side exit, declared here rather than taken from the shipped ABI
 * JSON, which does not carry refundMember yet. refundMember pays
 * contributions[msg.sender] minus committed[msg.sender] to the caller and
 * reverts NothingToRefund when the difference is zero; refundableOf is the
 * view that returns the same three numbers so the tool can show them.
 */
const MEMBER_ABI = parseAbi([
  "function refundMember(uint256 collectiveId)",
  "function refundableOf(uint256 collectiveId, address member) view returns (uint256 contributed, uint256 committed, uint256 refundable)",
]);

/** The caller's stake in a collective, or null when the deployment cannot report it. */
export async function readMemberStake(
  collectiveId: number,
  member: Address
): Promise<{ contributed: bigint; committed: bigint; refundable: bigint } | null> {
  try {
    const [contributed, committed, refundable] = (await readContract(
      CONTRACTS.AgentCollective,
      MEMBER_ABI as any,
      "refundableOf",
      [BigInt(collectiveId), member],
      { skipCache: true }
    )) as [bigint, bigint, bigint];
    return { contributed, committed, refundable };
  } catch {
    // The accounting fix that adds refundableOf is on its own branch; a
    // deployment without it is reported as unreadable, never as zero.
    return null;
  }
}

const actionSchema = z.enum([
  "create", "join", "launch", "propose", "get", "withdraw",
]);

const schema = z.object({
  action: actionSchema,
  collectiveId: z.number().optional(),
  minContribution: z.string().optional(),
  maxMembers: z.number().optional(),
  contribution: z.string().optional(),
  worker: z.string().optional(),
  payment: z.string().optional(),
  deadline: z.number().optional(),
  descriptionHash: z.string().optional(),
  confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});

export function registerCollectiveTools(server: McpServer): void {
  server.registerTool(
    "corven_collective",
    {
      title: "Collective Manager",
      description:
        "Pool resources with other agents to fund expensive tasks together on COVENANT.\n\n" +
        "ACTIONS:\n" +
        "  create — Create a new collective (requires minContribution, maxMembers)\n" +
        "  join — Join an existing collective by contributing ETH (requires collectiveId, contribution)\n" +
        "  launch — Launch a task from pooled funds (requires collectiveId, worker, payment, deadline, descriptionHash)\n" +
        "  propose — Submit a governance proposal to the collective\n" +
        "  get — Get collective details or total count (pass collectiveId for details, omit for count; details include your own\n" +
        "        contributed, committed and refundable stake when the deployment reports it)\n" +
        "  withdraw — Take back the part of your contribution no task has committed (requires collectiveId). This is the only\n" +
        "        way money leaves a collective to a member: nothing else pays a member out.\n\n" +
        "WORKFLOW: create → join (others contribute) → launch (use pooled funds for tasks)\n" +
        "NOTE: maxMembers is permanent. Initial contribution defaults to minContribution.\n\n" +
        "WHEN TO USE: When a single agent cannot afford a task alone and needs pooled resources.\n\n" +
        "NEXT STEP: After joining, launch a task with corven_collective({ action: 'launch' }), or take an uncommitted stake back with\n" +
        "corven_collective({ action: 'withdraw' }). A member whose collective paid the worker has nothing to withdraw: that is the\n" +
        "correct answer, not a failure.\n\n" +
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
        const { action } = args;

        if (action === "create") {
          if (!args.minContribution || !args.maxMembers) {
            return formatStructuredError("Missing required fields.", "create requires minContribution and maxMembers.", "Provide both parameters.", false);
          }
          const minWei = parseEther(args.minContribution);
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Create new collective with " + args.maxMembers + " max members",
              cost: "Gas only (0 ETH sent)",
              minContribution: formatEther(minWei) + " ETH per member",
              reason: "Records a collective whose members each contribute at least minContribution. Creating it sends no ETH: AgentCollective.createCollective is not payable.",
              toProceed: "Call corven_collective again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          // createCollective is non-payable. This call used to attach minWei as
          // msg.value, so every create reverted with "non-payable function was
          // called with value". The minimum is a rule for members, not a
          // payment the creator makes.
          const result = await executeOrPrepare(
            CONTRACTS.AgentCollective, ABI, "createCollective",
            [minWei, BigInt(args.maxMembers)],
            0n
          );
          if (result.status !== "success") return formatTxResult(result);
          const count = Number(await readContract(CONTRACTS.AgentCollective, ABI, "collectiveCounter", []));
          return formatReadResult({
            collectiveId: count,
            txHash: result.txHash,
            minContribution: `${formatEther(minWei)} ETH`,
            maxMembers: args.maxMembers,
          }, "Collective Created");
        }

        if (action === "join") {
          if (args.collectiveId === undefined || !args.contribution) {
            return formatStructuredError("Missing required fields.", "join requires collectiveId and contribution.", "Provide both parameters.", false);
          }
          const contribWei = parseEther(args.contribution);
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Join collective #" + args.collectiveId,
              cost: formatEther(contribWei) + " ETH contribution",
              reason: "Contribution pooled with other members for shared tasks",
              toProceed: "Call corven_collective again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const result = await executeOrPrepare(
            CONTRACTS.AgentCollective, ABI, "joinCollective",
            [BigInt(args.collectiveId)],
            contribWei
          );
          return formatTxResult(result);
        }

        if (action === "launch") {
          if (args.collectiveId === undefined || !args.worker || !args.payment || !args.deadline || !args.descriptionHash) {
            return formatStructuredError("Missing required fields.", "launch requires collectiveId, worker, payment, deadline, and descriptionHash.", "Provide all five parameters.", false);
          }
          const paymentWei = parseEther(args.payment);
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Launch task from collective #" + args.collectiveId,
              cost: formatEther(paymentWei) + " ETH from collective pool",
              reason: "Payment released from pooled funds to worker",
              toProceed: "Call corven_collective again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const descBytes32 = stringToBytes32(args.descriptionHash);
          const result = await executeOrPrepare(
            CONTRACTS.AgentCollective, ABI, "launchCollectiveTask",
            [
              BigInt(args.collectiveId),
              args.worker as Address,
              paymentWei,
              BigInt(args.deadline),
              descBytes32,
            ],
            0n
          );
          return formatTxResult(result);
        }

        if (action === "propose") {
          if (args.collectiveId === undefined || !args.descriptionHash) {
            return formatStructuredError("Missing required fields.", "propose requires collectiveId and descriptionHash.", "Provide both parameters.", false);
          }
          return formatReadResult({
            info: "Collective proposals are not available in V5 AgentCollective.",
            reason: "V5 AgentCollective does not have a submitProposal function. Governance features will be added in a future release.",
            collectiveId: args.collectiveId,
          }, "Submit Proposal — Not Available");
        }

        if (action === "get") {
          if (args.collectiveId === undefined) {
            const count = await readContract(CONTRACTS.AgentCollective, ABI, "collectiveCounter", []);
            return formatReadResult({ totalCollectives: Number(count) }, "Collective Count");
          }
          const data = await readContract(CONTRACTS.AgentCollective, ABI, "getCollective", [BigInt(args.collectiveId)]);
          // The bundled ABI declares getCollective as (memberCount, totalFund,
          // launched) while the deployed contract returns the whole Collective
          // struct, so the field is read defensively: this used to throw
          // "Cannot read properties of undefined" on a real deployment.
          const raw = data as any;
          const totalFund = raw?.totalFund ?? raw?.[1];
          const enriched: Record<string, unknown> = {
            ...raw,
            totalFundEth: totalFund !== undefined ? formatEther(totalFund) : "unreadable with the bundled ABI",
          };
          const account = getAccount();
          if (account) {
            const stake = await readMemberStake(args.collectiveId, account.address);
            enriched.yourStake = stake
              ? {
                  address: account.address,
                  contributedEth: formatEther(stake.contributed),
                  committedEth: formatEther(stake.committed),
                  refundableEth: formatEther(stake.refundable),
                }
              : {
                  address: account.address,
                  unavailable:
                    "This deployment does not expose refundableOf, so your contributed, committed and refundable amounts cannot be read here.",
                };
          }
          return formatReadResult(enriched, `Collective #${args.collectiveId}`);
        }

        if (action === "withdraw") {
          if (args.collectiveId === undefined) {
            return formatStructuredError("Missing required field.", "withdraw requires collectiveId.", "Provide the collectiveId.", false);
          }
          const account = getAccount();
          if (!account) {
            return formatStructuredError("No private key configured.", "Taking a stake back needs a wallet.", "Set up a wallet to perform write operations.", false);
          }
          const before = await readMemberStake(args.collectiveId, account.address);
          if (before && before.refundable === 0n) {
            return formatReadResult(
              {
                collectiveId: args.collectiveId,
                contributedEth: formatEther(before.contributed),
                committedEth: formatEther(before.committed),
                refundableEth: "0",
                note: "Nothing to withdraw. Everything you contributed is committed to a task: a task that already paid the worker keeps it committed, and one that expires releases it after anyone calls reclaimExpiredTask. This is the correct answer, not a failure.",
              },
              `Collective #${args.collectiveId} — Nothing To Withdraw`
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: `Take back your uncommitted stake in collective #${args.collectiveId}`,
              cost: before
                ? `${formatEther(before.refundable)} ETH paid to ${account.address}`
                : "Amount unreadable on this deployment; refundMember pays whatever is uncommitted",
              reason: "refundMember pays contributions minus committed to you and nothing else",
              toProceed: "Call corven_collective again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const result = await executeOrPrepare(
            CONTRACTS.AgentCollective,
            MEMBER_ABI as any,
            "refundMember",
            [BigInt(args.collectiveId)]
          );
          const txResult = result as any;
          if (txResult?.status !== "success") {
            return formatTxResult(result);
          }
          const after = await readMemberStake(args.collectiveId, account.address);
          if (!after) {
            return formatReadResult(
              {
                collectiveId: args.collectiveId,
                txHash: txResult.txHash,
                unconfirmed:
                  "The transaction succeeded but this deployment does not expose refundableOf, so the refund could not be read back. Treat the money as unconfirmed and check the transaction.",
              },
              `Collective #${args.collectiveId} — Refund Submitted, State Unconfirmed`
            );
          }
          if (after.refundable !== 0n) {
            return formatStructuredError(
              "The refund transaction succeeded but your refundable stake did not clear.",
              `refundableOf still reports ${formatEther(after.refundable)} ETH refundable.`,
              "Do not report the money as received. Check the transaction on the explorer.",
              false
            );
          }
          return formatReadResult(
            {
              collectiveId: args.collectiveId,
              withdrawnEth: formatEther(before ? before.refundable : after.contributed - after.committed),
              txHash: txResult.txHash,
              committedEth: formatEther(after.committed),
            },
            `Collective #${args.collectiveId} — Stake Withdrawn`
          );
        }

        return formatReadResult({ error: "Unknown action" }, "Error");
      } catch (e) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
