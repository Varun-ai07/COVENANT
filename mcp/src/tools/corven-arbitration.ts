/**
 * corven_arbitration — CovenantArbitration V5: disputes, rulings, settlement and
 * the void window.
 *
 * Why this exists as its own tool: the older corven_file_dispute / corven_cast_vote
 * / corven_get_dispute / corven_claim_reward tools describe a juror-voting
 * DisputeArbitration contract that V5 does not have. V5 has a single arbiter, an
 * evidence hash, per-party stakes, a signature-checked ruling and an escrow
 * settlement. None of that was reachable from a tool.
 */
import { z } from "zod";
import { formatEther, parseEther, type Address } from "viem";
import { getAccount, getPublicClient, getWalletClient, loadAbi, CONTRACTS, CHAIN } from "../config.js";
import { formatTxResult, formatReadResult, formatError } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import { readContract } from "../handlers/wallet.js";
import type { TxResult } from "../types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const ABI = loadAbi("CovenantArbitration");

// DisputeRuling, in declaration order.
const RULING = ["None", "ClientWins", "WorkerWins", "Split"];

async function waitAndFormat(hash: `0x${string}`): Promise<TxResult> {
  const client = getPublicClient();
  const receipt = await client.waitForTransactionReceipt({ hash });
  return { status: "success", txHash: hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
}

const schema = z.object({
  action: z.enum(["create", "stake", "rule", "settle", "void", "get", "split_bps", "void_window", "post_bond", "withdraw_bond", "challenge", "resolve_appeal"]),
  taskId: z.number().optional().describe("Escrow task id (action: create)"),
  disputeId: z.number().optional().describe("Dispute id (stake, rule, settle, void, get, split_bps)"),
  evidenceHash: z.string().optional().describe("bytes32 hash of the evidence bundle (action: create)"),
  amount: z.string().optional().describe("ETH to stake (action: stake, minimum 0.001)"),
  ruling: z.number().optional().describe("1 ClientWins, 2 WorkerWins, 3 Split (action: rule)"),
  splitBps: z.number().optional().describe("Worker's share in basis points, 0-10000 (action: rule with Split)"),
  arbiterSignature: z.string().optional().describe("Optional pre-signed ruling (action: rule); omit to have the connected arbiter wallet sign"),
  clientBps: z.number().optional().describe("Client share in basis points, 0-10000 (action: resolve_appeal)"),
  confirm: z.boolean().optional().default(false).describe("NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes."),
});

export function registerArbitrationTools(server: McpServer): void {
  server.registerTool(
    "corven_arbitration",
    {
      title: "Arbitration",
      description:
        "Disputes on COVENANT V5: file, stake, rule, settle, and void. One arbiter per dispute, signature-checked rulings, escrow settlement, and a staleness window for disputes nobody rules.\n\n" +
        "ACTIONS:\n" +
        "  create — File a dispute on an escrow task (needs taskId, evidenceHash). Caller must be the task's client or worker. Free apart from gas. The task moves to Disputed, which freezes release until it is settled. Reverts NotParty for anyone else and NotDisputable unless the task is Funded, Submitted or already Disputed.\n" +
        "  stake — Stake ETH on the dispute (needs disputeId, amount >= 0.001). Costs the amount, held by the arbitration contract until settlement. The losing side of a clear ruling forfeits 50% of its stake to the winner (STAKE_SLASH_BPS is 5000), so a 0.01 ETH stake loses 0.005 ETH; a Split award returns both stakes untouched. Reverts InsufficientStake below the minimum.\n" +
        "  rule — Record the arbiter's ruling (needs disputeId, ruling 1/2/3, splitBps). Gas only. Only the arbiter address may call it, and the ruling must carry the arbiter's own signature; the connected wallet signs it when the caller is the arbiter. For Split, splitBps is the WORKER's share (0-10000); ClientWins is 10000 client basis points and WorkerWins is 0. Reverts AlreadyRuled, AlreadySettled or InvalidSplit.\n" +
        "  settle — Execute a recorded ruling (needs disputeId). Anyone may call it once a ruling exists and its window has passed. It hands the split to the escrow, which pays the client and the worker and closes the task as Settled, then returns both stakes. Reverts NotRuled before a ruling exists, ChallengePending while a challenge is open, RulingDelayNotPassed until the ruling delay has elapsed (three days by default, counted from the appeal when one was resolved), AlreadySettled, or NotDisputable if the task already left Disputed.\n" +
        "  post_bond — Post ETH to the arbiter bond (needs amount). Arbiter only, gas plus the amount, held by the arbitration contract. A ruling is refused until the arbiter has enough free bond to cover the dispute: the larger of the minimum bond and the task amount times the bond rate. Reverts NotArbiter, or BondTooSmall on a zero amount.\n" +
        "  withdraw_bond — Take back bond that no dispute needs (needs amount). Arbiter only. The contract releases only the balance above the bonds committed to disputes that are ruled but not yet settled; the tool reads that first and tells you which disputes hold the rest. Reverts NotArbiter, or ExcessiveBondWithdraw past the free balance.\n" +
        "  challenge — Challenge a ruling inside its window (needs disputeId, amount). Client or worker only, and the challenge bond must be at least the arbiter bond tied up by this dispute. An open challenge stops settlement outright and puts the split in front of the appeal court, which is the contract owner. Reverts NotParty, NotRuled, ChallengeWindowClosed, ChallengeAlreadyOpen, AlreadyResolved or BondTooSmall.\n" +
        "  resolve_appeal — The appeal court decides a challenged ruling (needs disputeId, clientBps). Owner only. clientBps is the CLIENT share, 0-10000. A changed split pays the challenger out of the arbiter bond; an upheld ruling pays the other party out of the challenge bond. After it, settlement waits out the ruling delay again. Reverts NoChallenge, AlreadyResolved or InvalidSplit.\n" +
        "  void — Release both stakes from a dispute that will not be settled by a ruling (needs disputeId). Two ways in: the arbiter or owner, once the task has already left Disputed by another route; or anyone, once the void window has passed since the dispute was created and no ruling was recorded. IMPORTANT: voiding returns the stakes only. The escrow task stays Disputed and still has to be settled separately (corven_task action 'settle_dispute'). A void is not a decision.\n" +
        "  get — Read a dispute: task id, disputant, ruling, split in basis points, when it was created, the evidence hash, both stakes and whether it is settled. It also reads the arbiter authority state: when the ruling was recorded, the bond that ruling ties up, whether a challenge is open and for how much, whether an appeal was resolved and when, and when settlement becomes callable. Costs nothing.\n" +
        "  split_bps — Read the worker's share of a Split award in basis points. Costs nothing.\n" +
        "  void_window — Read the staleness window, in seconds, that has to pass before an unruled dispute can be voided by anyone, plus the contract's minimum and default. Costs nothing.\n\n" +
        "WORKFLOW: create -> stake (both parties) -> post_bond (arbiter, once, before the first ruling) -> rule (arbiter) -> settle after the ruling delay. A party that believes the ruling is wrong calls challenge inside the window, and the owner answers with resolve_appeal. If no ruling ever comes, anyone can void after the window, then the escrow owner settles the task.\n\n" +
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
        const arbAddress = (CONTRACTS as unknown as Record<string, Address>).CovenantArbitration;

        if (action === "create") {
          if (args.taskId === undefined) {
            return formatStructuredError(
              "create needs taskId.",
              "A dispute is always filed against an escrow task.",
              "Find the task id with corven_task({ action: 'list' }).",
              false
            );
          }
          if (!args.evidenceHash) {
            return formatStructuredError(
              "create needs evidenceHash.",
              "CovenantArbitration.createDispute stores a bytes32 evidence hash so the arbiter has something to rule on.",
              "Hash your evidence bundle (or an IPFS CID) to 32 bytes and pass it.",
              false
            );
          }
          const evidence = args.evidenceHash as `0x${string}`;
          if (!/^0x[0-9a-fA-F]{64}$/.test(evidence)) {
            return formatStructuredError(
              "evidenceHash must be a 32-byte hex value.",
              `Got ${args.evidenceHash}, which is not 0x + 64 hex characters.`,
              "Pass the bytes32 hash, not the raw text or a CID.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "File a dispute on task #" + args.taskId,
              cost: "0 ETH (gas only)",
              reason: "The task moves to Disputed and stays frozen until a ruling is settled. Filing is permanent; the dispute cannot be withdrawn, only settled or voided.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await write(arbAddress, "createDispute", [BigInt(args.taskId), evidence]);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "stake") {
          const disputeId = requireId(args.disputeId, "stake");
          if (disputeId instanceof Error) return formatError(disputeId);
          const amountWei = parseEther(args.amount || "0.001");
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Stake on dispute #" + args.disputeId,
              cost: formatEther(amountWei) + " ETH",
              reason: "Held by the arbitration contract until the dispute settles. A clear loss forfeits 50% of the stake (STAKE_SLASH_BPS 5000) to the other side; a split award returns it whole.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await write(arbAddress, "stakeForDispute", [disputeId], amountWei);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "rule") {
          const disputeId = requireId(args.disputeId, "rule");
          if (disputeId instanceof Error) return formatError(disputeId);
          if (args.ruling === undefined || args.ruling < 1 || args.ruling > 3) {
            return formatStructuredError(
              "rule needs a ruling of 1 (ClientWins), 2 (WorkerWins) or 3 (Split).",
              "The contract reverts InvalidRuling for anything outside 1-3.",
              "Pass ruling, and splitBps when ruling is 3.",
              false
            );
          }
          const splitBps = args.splitBps ?? 0;
          if (splitBps < 0 || splitBps > 10000) {
            return formatStructuredError(
              "splitBps must be 0-10000.",
              "splitBps is the worker's share in basis points; the contract reverts InvalidSplit outside that range.",
              "5000 splits the escrow evenly.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Record ruling " + RULING[args.ruling] + " on dispute #" + args.disputeId,
              splitBps,
              reason: "Only the arbiter can rule, and the ruling carries the arbiter's signature. Once recorded it cannot be changed; settle it to move money.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const signature = args.arbiterSignature
            ? (args.arbiterSignature as `0x${string}`)
            : await signRuling(arbAddress, disputeId, args.ruling, splitBps);
          const hash = await write(arbAddress, "submitRuling", [
            disputeId,
            args.ruling,
            splitBps,
            signature,
          ]);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "settle") {
          const disputeId = requireId(args.disputeId, "settle");
          if (disputeId instanceof Error) return formatError(disputeId);
          const dispute = await readDispute(arbAddress, disputeId);
          if (Number(dispute.ruling) === 0) {
            return formatStructuredError(
              `Dispute #${args.disputeId} has no ruling yet.`,
              "settleDispute reverts NotRuled until the arbiter records one.",
              "Ask the arbiter to rule (corven_arbitration action 'rule'), or void the dispute after the void window.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Settle dispute #" + args.disputeId,
              ruling: RULING[Number(dispute.ruling)] ?? String(dispute.ruling),
              splitBps: Number(dispute.splitBps),
              reason: "Pays the escrow split to the client and the worker, closes the task as Settled, and returns both stakes.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await write(arbAddress, "settleDispute", [disputeId]);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "void") {
          const disputeId = requireId(args.disputeId, "void");
          if (disputeId instanceof Error) return formatError(disputeId);
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Void dispute #" + args.disputeId,
              cost: "0 ETH (gas only)",
              reason: "Returns both stakes to the people who staked them. It does NOT resolve the escrow task, which stays Disputed and still needs corven_task action 'settle_dispute'.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await write(arbAddress, "voidDispute", [disputeId]);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "post_bond") {
          const amountWei = parseEther(args.amount || "0");
          if (amountWei === 0n) {
            return formatStructuredError(
              "post_bond needs an amount.",
              "CovenantArbitration.postArbiterBond reverts BondTooSmall on a zero value.",
              "Pass the ETH to bond, for example amount: '0.01'.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Post " + formatEther(amountWei) + " ETH to the arbiter bond",
              cost: formatEther(amountWei) + " ETH held by the arbitration contract, plus gas",
              reason: "Only the arbiter can post it. The bond is what makes a ruling cost something: submitRuling refuses unless the free bond covers this dispute, and a ruling reversed on appeal pays the challenger out of it.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await write(arbAddress, "postArbiterBond", [], amountWei);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "withdraw_bond") {
          const amountWei = parseEther(args.amount || "0");
          if (amountWei === 0n) {
            return formatStructuredError(
              "withdraw_bond needs an amount.",
              "Pass the ETH to withdraw from the free part of the bond.",
              "Read the free balance with corven_arbitration({ action: 'get' }) on the disputes holding it, or start with a small amount.",
              false
            );
          }
          const [bondRaw, committedRaw, countRaw] = await Promise.all([
            readContract(arbAddress, ABI, "arbiterBond", [], { skipCache: true }),
            readContract(arbAddress, ABI, "committedBonds", [], { skipCache: true }),
            readContract(arbAddress, ABI, "disputeCount", [], { skipCache: true }),
          ]);
          const bondWei = BigInt(bondRaw);
          const committedWei = BigInt(committedRaw);
          const freeWei = bondWei > committedWei ? bondWei - committedWei : 0n;
          if (amountWei > freeWei) {
            const open = await openBondDisputes(arbAddress, BigInt(countRaw));
            return formatStructuredError(
              `Only ${formatEther(freeWei)} ETH of the ${formatEther(bondWei)} ETH bond is free to withdraw.`,
              `${formatEther(committedWei)} ETH is committed to ${open.length === 1 ? "one dispute" : `${open.length} disputes`} that ${open.length === 1 ? "is" : "are"} ruled but not yet settled` +
                (open.length ? ` (#${open.map((d) => d.id).join(", #")}).` : ".") +
                " withdrawArbiterBond releases only the balance above those commitments and reverts ExcessiveBondWithdraw past it.",
              `Withdraw ${formatEther(freeWei)} ETH or less, or settle the outstanding disputes first.`,
              true
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Withdraw " + formatEther(amountWei) + " ETH from the arbiter bond",
              amount: formatEther(amountWei) + " ETH",
              bondEth: formatEther(bondWei),
              committedEth: formatEther(committedWei),
              freeAfterEth: formatEther(freeWei - amountWei),
              reason: "Only the arbiter can withdraw, and only the part of the bond no ruled-but-unsettled dispute needs. The rest stays until those disputes settle or their appeals resolve.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await write(arbAddress, "withdrawArbiterBond", [amountWei]);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "challenge") {
          const disputeId = requireId(args.disputeId, "challenge");
          if (disputeId instanceof Error) return formatError(disputeId);
          const needed = await readContract(arbAddress, ABI, "arbiterBondByDispute", [disputeId], { skipCache: true });
          const neededWei = BigInt(needed);
          const amountWei = parseEther(args.amount || "0");
          if (amountWei < neededWei) {
            return formatStructuredError(
              `The challenge bond for dispute #${args.disputeId} is ${formatEther(neededWei)} ETH.`,
              "challengeRuling reverts BondTooSmall below the bond the ruling tied up for this dispute, so escalating costs the challenger as much as the ruling is risking.",
              `Pass amount: '${formatEther(neededWei)}' or more.`,
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Challenge the ruling on dispute #" + args.disputeId,
              cost: formatEther(amountWei) + " ETH challenge bond, plus gas",
              reason: "Only the client or the worker may challenge, and only inside the ruling window. While the challenge is open the ruling cannot be settled; the owner decides the appeal. A challenge that fails pays the other party out of your bond.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await write(arbAddress, "challengeRuling", [disputeId], amountWei);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "resolve_appeal") {
          const disputeId = requireId(args.disputeId, "resolve_appeal");
          if (disputeId instanceof Error) return formatError(disputeId);
          const bps = args.clientBps;
          if (bps === undefined || !Number.isInteger(bps) || bps < 0 || bps > 10000) {
            return formatStructuredError(
              "resolve_appeal needs clientBps between 0 and 10000.",
              "resolveAppeal takes the client final share in basis points and reverts InvalidSplit above 10000.",
              "Pass 10000 for the client in full, 0 for the worker in full, or a split in between.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Resolve the appeal on dispute #" + args.disputeId,
              clientBps: bps,
              workerBps: 10000 - bps,
              cost: "0 ETH (gas only)",
              reason: "Only the contract owner may call it, and only while a challenge is open. It sets the final split, releases the arbiter bond for this dispute, and settlement waits out the ruling delay again from now.",
              toProceed: "Call corven_arbitration again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await write(arbAddress, "resolveAppeal", [disputeId, bps]);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "get") {
          const disputeId = requireId(args.disputeId, "get");
          if (disputeId instanceof Error) return formatError(disputeId);
          const d = await readDispute(arbAddress, disputeId);
          const [
            ruledAt,
            arbiterBondForDispute,
            challengeOpenFlag,
            challengerAddress,
            challengeBondWei,
            appealResolvedFlag,
            appealResolvedAtRaw,
            finalBps,
            rulingDelayRaw,
            defaultRulingDelayRaw,
          ] = await Promise.all([
            readContract(arbAddress, ABI, "ruledAt", [disputeId], { skipCache: true }),
            readContract(arbAddress, ABI, "arbiterBondByDispute", [disputeId], { skipCache: true }),
            readContract(arbAddress, ABI, "challengeOpen", [disputeId], { skipCache: true }),
            readContract(arbAddress, ABI, "challenger", [disputeId], { skipCache: true }),
            readContract(arbAddress, ABI, "challengeBond", [disputeId], { skipCache: true }),
            readContract(arbAddress, ABI, "appealResolved", [disputeId], { skipCache: true }),
            readContract(arbAddress, ABI, "appealResolvedAt", [disputeId], { skipCache: true }),
            readContract(arbAddress, ABI, "finalClientBps", [disputeId], { skipCache: true }),
            readContract(arbAddress, ABI, "rulingDelay", [], { skipCache: true }),
            readContract(arbAddress, ABI, "DEFAULT_RULING_DELAY", [], { skipCache: true }),
          ]);
          if (BigInt(d.taskId) === 0n) {
            return formatStructuredError(
              `No dispute with id ${args.disputeId}.`,
              "getDispute returns an empty record for an unknown id.",
              "Read the dispute count or the transaction that created it.",
              false
            );
          }
          // The contract reads a stored zero as the default, so report the delay that
          // settleDispute will actually apply, not the raw storage slot.
          const rulingDelaySeconds =
            BigInt(rulingDelayRaw) === 0n ? Number(defaultRulingDelayRaw) : Number(rulingDelayRaw);
          const schedule = settlementSchedule({
            ruling: Number(d.ruling),
            settled: Boolean(d.settled),
            challengeOpen: Boolean(challengeOpenFlag),
            ruledAt: Number(ruledAt),
            appealResolved: Boolean(appealResolvedFlag),
            appealResolvedAt: Number(appealResolvedAtRaw),
            rulingDelaySeconds,
            nowSeconds: Math.floor(Date.now() / 1000),
          });
          return formatReadResult({
            disputeId: String(disputeId),
            taskId: String(d.taskId),
            disputant: d.disputant,
            ruling: RULING[Number(d.ruling)] ?? String(d.ruling),
            workerSplitBps: Number(d.splitBps),
            clientBpsIfSettled:
              Number(d.ruling) === 1 ? 10000 : Number(d.ruling) === 2 ? 0 : 10000 - Number(d.splitBps),
            createdAt: Number(d.createdAt),
            evidenceHash: d.evidenceHash,
            clientStakeEth: formatEther(BigInt(d.clientStake)),
            workerStakeEth: formatEther(BigInt(d.workerStake)),
            settled: Boolean(d.settled),
            rulingRecordedAt: Number(ruledAt),
            arbiterBondEth: formatEther(arbiterBondForDispute),
            challengeOpen: Boolean(challengeOpenFlag),
            challenger: challengerAddress,
            challengeBondEth: formatEther(challengeBondWei),
            appealResolved: Boolean(appealResolvedFlag),
            finalClientBps: Number(finalBps),
            appealResolvedAt: Number(appealResolvedAtRaw),
            rulingDelaySeconds,
            settleableAt: schedule.callableAt,
            settleableNow: schedule.callableNow,
            settlementBlockedBy: schedule.blockedBy,
          }, `Dispute #${disputeId}`);
        }

        if (action === "split_bps") {
          const disputeId = requireId(args.disputeId, "split_bps");
          if (disputeId instanceof Error) return formatError(disputeId);
          const bps = await readContract(arbAddress, ABI, "splitBpsOf", [disputeId]);
          return formatReadResult({
            disputeId: String(disputeId),
            workerSplitBps: Number(bps),
            note: "Worker's share of a Split award. The client receives 10000 minus this.",
          }, "Split");
        }

        if (action === "void_window") {
          const [window, min, def] = await Promise.all([
            readContract(arbAddress, ABI, "disputeVoidWindow", [], { skipCache: true }),
            readContract(arbAddress, ABI, "MIN_VOID_WINDOW", []),
            readContract(arbAddress, ABI, "DEFAULT_VOID_WINDOW", []),
          ]);
          // The contract reads a stored zero as the default, so report the effective value.
          const effective = BigInt(window) === 0n ? BigInt(def) : BigInt(window);
          return formatReadResult({
            disputeVoidWindowSeconds: Number(effective),
            disputeVoidWindowDays: Number(effective) / 86400,
            storedValue: String(window),
            minimumSeconds: Number(min),
            defaultSeconds: Number(def),
            note: "After this long with no ruling, anyone may void the dispute and reclaim both stakes. A recorded ruling always wins: a ruled dispute must be settled, not voided.",
          }, "Void window");
        }

        return formatReadResult({ error: "Unknown action" }, "Error");
      } catch (e) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}

/**
 * When a settle call stops reverting, read off the same fields settleDispute
 * reads and in the same order: a settled dispute is done, an unruled one has
 * nothing to settle, an open challenge sends the split to the appeal court, and
 * otherwise the clock runs from the appeal when one was resolved and from the
 * ruling when none was. An open challenge has no knowable settle time, because
 * resolving it restarts the clock, so it reports none rather than a stale one.
 */
export type SettlementSchedule = {
  callableAt: number | null;
  callableNow: boolean;
  blockedBy: "already_settled" | "no_ruling" | "challenge_open" | "ruling_delay" | null;
};

export function settlementSchedule(state: {
  ruling: number;
  settled: boolean;
  challengeOpen: boolean;
  ruledAt: number;
  appealResolved: boolean;
  appealResolvedAt: number;
  rulingDelaySeconds: number;
  nowSeconds: number;
}): SettlementSchedule {
  if (state.settled) return { callableAt: null, callableNow: false, blockedBy: "already_settled" };
  if (state.ruling === 0) return { callableAt: null, callableNow: false, blockedBy: "no_ruling" };
  if (state.challengeOpen) return { callableAt: null, callableNow: false, blockedBy: "challenge_open" };
  const clockStart = state.appealResolved ? state.appealResolvedAt : state.ruledAt;
  const callableAt = clockStart + state.rulingDelaySeconds;
  const callableNow = state.nowSeconds >= callableAt;
  return { callableAt, callableNow, blockedBy: callableNow ? null : "ruling_delay" };
}

/**
 * The disputes currently holding part of the arbiter bond, so a refused
 * withdrawal can name them instead of reporting a number. Reads are bounded: a
 * contract with thousands of disputes would cost more RPC calls than the
 * sentence is worth, so the scan stops and says so.
 */
async function openBondDisputes(
  address: Address,
  disputeCount: bigint,
  limit = 200
): Promise<Array<{ id: string; wei: bigint }>> {
  const total = Number(disputeCount);
  const first = Math.max(1, total - limit + 1);
  const ids: bigint[] = [];
  for (let id = first; id <= total; id++) ids.push(BigInt(id));
  const open: Array<{ id: string; wei: bigint }> = [];
  for (let i = 0; i < ids.length; i += 25) {
    const batch = ids.slice(i, i + 25);
    const bonds = await Promise.all(
      batch.map((id) =>
        readContract(address, ABI, "arbiterBondByDispute", [id], { skipCache: true })
      )
    );
    batch.forEach((id, index) => {
      const wei = BigInt(bonds[index] as bigint);
      if (wei > 0n) open.push({ id: String(id), wei });
    });
  }
  return open;
}

function requireId(value: number | undefined, action: string): bigint | Error {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return new Error(`${action} needs disputeId.`);
  }
  return BigInt(value);
}

async function write(
  address: Address,
  functionName: string,
  args: readonly unknown[],
  value?: bigint
): Promise<`0x${string}`> {
  const walletClient = getWalletClient();
  const account = getAccount();
  if (!walletClient || !account) {
    throw new Error("Wallet required. Set PRIVATE_KEY in ~/.covenant/config.json");
  }
  return await walletClient.writeContract({
    address,
    abi: ABI,
    functionName: functionName as never,
    args: args as never,
    value,
    chain: CHAIN,
    account,
  });
}

async function readDispute(address: Address, disputeId: bigint) {
  return await readContract(address, ABI, "getDispute", [disputeId], { skipCache: true });
}

/**
 * The arbiter's ruling signature: keccak256(abi.encodePacked(disputeId, ruling,
 * splitBps, chainId, arbitrationAddress)) under the EIP-191 personal prefix,
 * exactly what CovenantArbitration.submitRuling recovers.
 */
async function signRuling(
  address: Address,
  disputeId: bigint,
  ruling: number,
  splitBps: number
): Promise<`0x${string}`> {
  const walletClient = getWalletClient();
  const account = getAccount();
  if (!walletClient || !account) {
    throw new Error("Wallet required to sign a ruling. Set PRIVATE_KEY in ~/.covenant/config.json");
  }
  const chainId = BigInt(await getPublicClient().getChainId());
  const { keccak256, encodePacked } = await import("viem");
  const packed = keccak256(
    encodePacked(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, ruling, splitBps, chainId, address]
    )
  );
  // The account object, not its address: a bare address makes viem fall back to
  // the node's personal_sign, which the public Base Sepolia endpoints do not
  // serve, so a ruling signature failed there every time. The object signs
  // locally.
  return await walletClient.signMessage({
    account,
    message: { raw: packed },
  });
}
