/**
 * corven_batch — Parallel task batches
 *
 * Consolidates: corven_create_batch, corven_aggregate_results,
 *               corven_get_batch, corven_get_batch_status,
 *               corven_check_batch_submitted, corven_get_aggregated_result
 */
import { z } from "zod";
import { parseEther, formatEther, parseAbi, type Address, isAddress } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import { stringToBytes32, stringsToBytes32 } from "../utils.js";
import { loadStore, saveStore } from "../lib/store.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

interface BatchTaskStatus {
  taskId: number;
  status: string;
  /** null unless something on chain produced a score: aggregateResults returns a hash, not a score. */
  score: number | null;
}

interface BatchStatusRecord {
  tasks: BatchTaskStatus[];
  createdAt: number;
  completedAt: number | null;
  /** Subtask indices whose escrow money the client has reclaimed on chain. */
  reclaimed: number[];
}

const ABI = loadAbi("ParallelTaskBatch");

/**
 * The reclaim exit, declared here because the bundled ABI JSON does not carry
 * it: the deployed ParallelTaskBatch has reclaimExpiredTask, taskReclaimed,
 * claimable and withdraw, but the manifest in src/abis was generated before
 * they existed, so calling them through it fails with "Function not found on
 * ABI". Found by running the tool against a local chain, not by reading.
 */
const RECLAIM_ABI = parseAbi([
  "function reclaimExpiredTask(uint256 batchId, uint256 index) returns (uint128 refunded)",
  "function taskReclaimed(uint256 batchId, uint256 index) view returns (bool)",
  "function claimable(address account) view returns (uint256)",
  "function withdraw()",
]);

const BATCH_STATUS: Record<number, string> = {
  0: "Pending",
  1: "InProgress",
  2: "Aggregated",
  3: "Completed",
  4: "Failed",
};

/**
 * The batch id the chain assigned, or null when the counter did not move.
 *
 * createBatch returns the id but a sent transaction does not, so the id has to
 * be read back from batchCounter. The tool used to fall back to the receipt
 * block number, which is not a batch id, so progress and cancel answered
 * "Batch not found" for the batch that had just been created.
 */
export function resolveCreatedBatchId(counterBefore: bigint, counterAfter: bigint): number | null {
  if (counterAfter <= counterBefore) return null;
  return Number(counterAfter);
}

/** Statuses that mean aggregateResults really ran. */
const AGGREGATED_STATUSES = ["Completed", "Aggregated"];

/**
 * The record to keep after an aggregate, or null when the chain did not
 * aggregate the batch.
 *
 * aggregateResults reverts NotAllSubmitted unless every subtask is Submitted,
 * and it stores a hash rather than a per-task score. The tool used to write
 * "completed" and a score of 100 into the store before sending anything, so a
 * reverted aggregate left 100% progress and a score no verifier produced.
 */
export function batchRecordAfterAggregate(
  rec: BatchStatusRecord | undefined,
  statusLabel: string,
  now: number = Date.now()
): BatchStatusRecord | null {
  if (!AGGREGATED_STATUSES.includes(statusLabel)) return null;
  if (!rec) return null;
  return {
    ...rec,
    tasks: rec.tasks.map((t) => ({ ...t, status: "completed", score: null })),
    completedAt: now,
  };
}

const actionSchema = z.enum([
  "create", "submit", "verify", "get", "check", "progress", "cancel", "withdraw",
]);

const schema = z.object({
  action: actionSchema,
  batchId: z.number().optional(),
  index: z.number().optional().describe("Subtask index to reclaim (for cancel). Omit to reclaim the first subtask not yet reclaimed."),
  workers: z.array(z.string()).optional(),
  payments: z.array(z.string()).optional(),
  deadlines: z.array(z.number()).optional(),
  descriptionHashes: z.array(z.string()).optional(),
  aggregationSpec: z.string().optional(),
  confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});

export function registerBatchTools(server: McpServer): void {
  server.registerTool(
    "corven_batch",
    {
      title: "Batch Manager",
      description:
        "Run multiple tasks in parallel via COVENANT batches — create, submit, and aggregate results.\n\n" +
        "ACTIONS:\n" +
        "  create — Create a batch of parallel tasks (workers, payments, deadlines, descriptionHashes, aggregationSpec)\n" +
        "  submit — Worker submits deliverable for a batch subtask\n" +
        "  verify — Finalize batch by aggregating all results (requires batchId)\n" +
        "  get — Get batch details or total count (pass batchId for details, omit for count)\n" +
        "  check — Check if all subtasks are submitted (requires batchId)\n" +
        "  progress — Get real-time batch progress with per-task status (requires batchId)\n" +
        "  cancel — Reclaim the client's money from ONE subtask whose deadline has passed (requires batchId, optional index).\n" +
        "           ParallelTaskBatch has no batch-wide cancel: the escrow task for each worker can only be refunded to the\n" +
        "           client after that subtask's own deadline, one at a time, and the refund lands in withdraw().\n" +
        "  withdraw — Take back every refund cancel() has credited to you (requires nothing else)\n\n" +
        "WORKFLOW: create → workers execute → check (all submitted?) → verify (aggregate)\n" +
        "FEE: 1% protocol fee per subtask. Max 50 workers per batch.\n\n" +
        "WHEN TO USE: When you need to execute multiple related tasks in parallel and aggregate results.\n\n" +
        "NEXT STEP: After workers complete, verify the batch with corven_batch({ action: 'verify' })\n\n" +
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
          if (!args.workers || !args.payments || !args.deadlines || !args.descriptionHashes || !args.aggregationSpec) {
            return formatStructuredError("Missing required fields.", "create requires workers, payments, deadlines, descriptionHashes, and aggregationSpec.", "Provide all five parameters as arrays of equal length.", false);
          }
          if (args.workers.length !== args.payments.length || args.workers.length !== args.deadlines.length || args.workers.length !== args.descriptionHashes.length) {
            return formatStructuredError("Array length mismatch.", "All arrays must have the same length.", "Ensure workers, payments, deadlines, and descriptionHashes arrays are all the same size.", false);
          }
          const paymentsWei = args.payments.map(p => parseEther(p));
          const totalPayment = paymentsWei.reduce((sum, p) => sum + p, 0n);
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Create batch of " + args.workers.length + " parallel tasks",
              cost: formatEther(totalPayment) + " ETH total",
              reason: "Total payment locked in escrow for all workers",
              toProceed: "Call corven_batch again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const descBytes32 = stringsToBytes32(args.descriptionHashes);
          const aggBytes32 = stringToBytes32(args.aggregationSpec);

          const counterBefore = BigInt(
            (await readContract(CONTRACTS.ParallelTaskBatch, ABI, "batchCounter", [], { skipCache: true })) as bigint
          );
          const result = await executeOrPrepare(
            CONTRACTS.ParallelTaskBatch, ABI, "createBatch",
            [
              args.workers as Address[],
              paymentsWei,
              args.deadlines.map(BigInt),
              descBytes32,
              aggBytes32,
            ],
            totalPayment
          );
          const txResult = result as any;
          if (txResult?.status !== "success") {
            // Nothing is recorded for a write the chain did not take.
            return formatTxResult(result);
          }
          const counterAfter = BigInt(
            (await readContract(CONTRACTS.ParallelTaskBatch, ABI, "batchCounter", [], { skipCache: true })) as bigint
          );
          const newBatchId = resolveCreatedBatchId(counterBefore, counterAfter);
          if (newBatchId === null) {
            return formatStructuredError(
              "The batch transaction succeeded but no batch id could be read back.",
              "ParallelTaskBatch.batchCounter did not advance, so the id the chain assigned is unknown.",
              "Do not treat this batch as tracked. Check the transaction on the explorer before retrying.",
              false
            );
          }
          const batchStatusStore = loadStore<Record<string, BatchStatusRecord>>("batch_status", {});
          batchStatusStore[String(newBatchId)] = {
            tasks: args.workers.map((_: string, i: number) => ({
              taskId: i,
              status: "pending",
              score: null,
            })),
            createdAt: Date.now(),
            completedAt: null,
            reclaimed: [],
          };
          saveStore("batch_status", batchStatusStore);
          return formatReadResult(
            {
              batchId: newBatchId,
              subtasks: args.workers.length,
              totalCostEth: formatEther(totalPayment),
              txHash: txResult.txHash,
              note: "Track it with corven_batch({ action: 'progress', batchId: " + newBatchId + " }).",
            },
            `Batch #${newBatchId} Created`
          );
        }

        if (action === "submit") {
          if (args.batchId === undefined) {
            return formatStructuredError("Missing required field.", "submit requires batchId.", "Provide the batchId.", false);
          }
          // No local status is written here. Whether a subtask is submitted is
          // the escrow's fact, not this store's, and this action cannot reach it.
          const batchStatusStore = loadStore<Record<string, BatchStatusRecord>>("batch_status", {});
          const rec = batchStatusStore[String(args.batchId)];
          return formatReadResult({
            info: "Batch subtask submission is not available in V5 ParallelTaskBatch.",
            reason: "The worker submits through the escrow task itself; the batch contract has no submit path and this action sends no transaction.",
            batchId: args.batchId,
            trackedStatus: rec ? rec.tasks.map(t => ({ taskId: t.taskId, status: t.status })) : null,
          }, "Batch Submit — Not Available");
        }

        if (action === "verify") {
          if (args.batchId === undefined) {
            return formatStructuredError("Missing required field.", "verify requires batchId.", "Provide the batchId.", false);
          }
          const result = await executeOrPrepare(
            CONTRACTS.ParallelTaskBatch, ABI, "aggregateResults",
            [BigInt(args.batchId)],
            0n
          );
          const txResult = result as any;
          if (txResult?.status !== "success") {
            // The record is left alone: a reverted aggregateResults used to leave
            // "completed, score 100" behind for a batch that never aggregated.
            return formatTxResult(result);
          }
          const chainBatch = (await readContract(
            CONTRACTS.ParallelTaskBatch, ABI, "getBatch", [BigInt(args.batchId)], { skipCache: true }
          )) as any;
          const statusLabel = BATCH_STATUS[chainBatch?.status] ?? "Unknown";
          if (statusLabel !== "Completed" && statusLabel !== "Aggregated") {
            return formatStructuredError(
              "The transaction succeeded but the batch is not aggregated on chain.",
              `The chain still reports batch #${args.batchId} as ${statusLabel}.`,
              "Do not report this batch as verified. Re-read it with corven_batch({ action: 'get' }).",
              false
            );
          }
          const batchStatusStore = loadStore<Record<string, BatchStatusRecord>>("batch_status", {});
          const updated = batchRecordAfterAggregate(batchStatusStore[String(args.batchId)], statusLabel);
          if (updated) {
            batchStatusStore[String(args.batchId)] = updated;
            saveStore("batch_status", batchStatusStore);
          }
          return formatReadResult(
            { batchId: args.batchId, status: statusLabel, txHash: txResult.txHash },
            `Batch #${args.batchId} Aggregated`
          );
        }

        if (action === "get") {
          if (args.batchId === undefined) {
            const count = await readContract(CONTRACTS.ParallelTaskBatch, ABI, "batchCounter", []);
            return formatReadResult({ totalBatches: Number(count) }, "Batch Count");
          }
          const data = await readContract(CONTRACTS.ParallelTaskBatch, ABI, "getBatch", [BigInt(args.batchId)]);
          const enriched = {
            client: (data as any).client,
            totalBudgetEth: formatEther((data as any).totalBudget),
            taskIds: (data as any).taskIds.map((id: bigint) => Number(id)),
            aggregationSpec: (data as any).aggregationSpec,
            statusLabel: BATCH_STATUS[(data as any).status] ?? "Unknown",
            createdAt: (data as any).createdAt,
          };
          return formatReadResult(enriched, `Batch #${args.batchId}`);
        }

        if (action === "check") {
          if (args.batchId === undefined) {
            return formatStructuredError("Missing required field.", "check requires batchId.", "Provide the batchId.", false);
          }
          const batch = await readContract(CONTRACTS.ParallelTaskBatch, ABI, "getBatch", [BigInt(args.batchId)]);
          const status = BATCH_STATUS[(batch as any).status] ?? "Unknown";
          return formatReadResult({ batchId: args.batchId, status, allSubmitted: status === "Completed" || status === "Aggregated" }, `Batch #${args.batchId} Status`);
        }

        if (action === "progress") {
          if (args.batchId === undefined) {
            return formatStructuredError("Missing required field.", "progress requires batchId.", "Provide the batchId.", false);
          }
          const batchStatusStore = loadStore<Record<string, BatchStatusRecord>>("batch_status", {});
          const rec = batchStatusStore[String(args.batchId)];
          if (!rec) {
            return formatStructuredError("Batch not found.", "No tracked status for batch " + args.batchId, "Ensure the batch was created via corven_batch create.", false);
          }
          const completed = rec.tasks.filter(t => t.status === "completed").length;
          const total = rec.tasks.length;
          return formatReadResult({
            batchId: args.batchId,
            reclaimed: rec.reclaimed ?? [],
            completed,
            total,
            percentage: total > 0 ? Math.round((completed / total) * 100) : 0,
            createdAt: new Date(rec.createdAt).toISOString(),
            completedAt: rec.completedAt ? new Date(rec.completedAt).toISOString() : null,
            tasks: rec.tasks.map(t => ({ taskId: t.taskId, status: t.status, score: t.score })),
          }, `Batch #${args.batchId} Progress`);
        }

        if (action === "cancel") {
          if (args.batchId === undefined) {
            return formatStructuredError("Missing required field.", "cancel requires batchId.", "Provide the batchId.", false);
          }
          const account = getAccount();
          if (!account) {
            return formatStructuredError("No private key configured.", "Reclaiming a batch refund needs a wallet.", "Set up a wallet to perform write operations.", false);
          }
          const batch = (await readContract(
            CONTRACTS.ParallelTaskBatch, ABI, "getBatch", [BigInt(args.batchId)], { skipCache: true }
          )) as any;
          if (!batch || String(batch.client) === "0x0000000000000000000000000000000000000000") {
            return formatStructuredError(
              `Batch #${args.batchId} does not exist on chain.`,
              "ParallelTaskBatch.getBatch returned an empty batch.",
              "Check the batch id with corven_batch({ action: 'get' }).",
              false
            );
          }
          if (String(batch.client).toLowerCase() !== account.address.toLowerCase()) {
            return formatStructuredError(
              `Only the client of batch #${args.batchId} can reclaim its money.`,
              `The batch client is ${batch.client}; this wallet is ${account.address}.`,
              "Ask the client wallet to reclaim.",
              false
            );
          }
          const taskIds: bigint[] = (batch.taskIds ?? []).map((t: bigint) => BigInt(t));

          // Which subtasks are already reclaimed is the chain's answer.
          const already: number[] = [];
          for (let i = 0; i < taskIds.length; i++) {
            const done = await readContract(
              CONTRACTS.ParallelTaskBatch, RECLAIM_ABI as any, "taskReclaimed", [BigInt(args.batchId), BigInt(i)], { skipCache: true }
            );
            if (done) already.push(i);
          }
          const target = args.index !== undefined ? args.index : [...taskIds.keys()].find(i => !already.includes(i));
          if (target === undefined) {
            const claimable = (await readContract(CONTRACTS.ParallelTaskBatch, RECLAIM_ABI as any, "claimable", [account.address], { skipCache: true })) as bigint;
            return formatReadResult(
              {
                batchId: args.batchId,
                alreadyReclaimed: already,
                claimableEth: formatEther(claimable),
                note: "Every subtask has already been reclaimed. Take the refund with corven_batch({ action: 'withdraw' }).",
              },
              `Batch #${args.batchId} — Nothing Left To Reclaim`
            );
          }
          if (target < 0 || target >= taskIds.length) {
            return formatStructuredError(
              `Subtask ${target} does not exist in batch #${args.batchId}.`,
              `The batch has ${taskIds.length} subtasks, indexed from 0.`,
              "Pass index within that range.",
              false
            );
          }

          const result = await executeOrPrepare(
            CONTRACTS.ParallelTaskBatch, RECLAIM_ABI as any, "reclaimExpiredTask",
            [BigInt(args.batchId), BigInt(target)],
            0n
          );
          const txResult = result as any;
          if (txResult?.status !== "success") {
            return formatTxResult(result);
          }
          const nowReclaimed = (await readContract(
            CONTRACTS.ParallelTaskBatch, RECLAIM_ABI as any, "taskReclaimed", [BigInt(args.batchId), BigInt(target)], { skipCache: true }
          )) as boolean;
          if (!nowReclaimed) {
            return formatStructuredError(
              "The reclaim transaction succeeded but the subtask is still not marked reclaimed.",
              "ParallelTaskBatch.taskReclaimed is still false for this index, so no refund was credited.",
              "Do not report the money as recovered. Check the transaction on the explorer.",
              false
            );
          }
          const remaining = [...taskIds.keys()].filter(i => i !== target && !already.includes(i));
          const claimable = (await readContract(CONTRACTS.ParallelTaskBatch, RECLAIM_ABI as any, "claimable", [account.address], { skipCache: true })) as bigint;
          const batchStatusStore = loadStore<Record<string, BatchStatusRecord>>("batch_status", {});
          const rec = batchStatusStore[String(args.batchId)];
          if (rec) {
            rec.reclaimed = [...new Set([...(rec.reclaimed ?? []), target])];
            saveStore("batch_status", batchStatusStore);
          }
          return formatReadResult(
            {
              batchId: args.batchId,
              reclaimedSubtask: target,
              txHash: txResult.txHash,
              claimableEth: formatEther(claimable),
              subtasksStillFunded: remaining,
              note: remaining.length
                ? `Reclaimed subtask ${target} only. ${remaining.length} subtask(s) are still funded; each can be reclaimed once its own deadline passes.`
                : "Every subtask is now reclaimed. Take the refund with corven_batch({ action: 'withdraw' }).",
            },
            `Batch #${args.batchId} — Subtask ${target} Reclaimed`
          );
        }

        if (action === "withdraw") {
          const account = getAccount();
          if (!account) {
            return formatStructuredError("No private key configured.", "Withdrawing needs a wallet.", "Set up a wallet to perform write operations.", false);
          }
          const before = (await readContract(
            CONTRACTS.ParallelTaskBatch, RECLAIM_ABI as any, "claimable", [account.address], { skipCache: true }
          )) as bigint;
          if (before === 0n) {
            return formatStructuredError(
              "There is nothing to withdraw.",
              "ParallelTaskBatch.claimable is 0 for this wallet: no reclaimed batch refund is waiting.",
              "Reclaim a subtask first with corven_batch({ action: 'cancel', batchId }).",
              false
            );
          }
          const result = await executeOrPrepare(CONTRACTS.ParallelTaskBatch, RECLAIM_ABI as any, "withdraw", [], 0n);
          const txResult = result as any;
          if (txResult?.status !== "success") {
            return formatTxResult(result);
          }
          const after = (await readContract(
            CONTRACTS.ParallelTaskBatch, RECLAIM_ABI as any, "claimable", [account.address], { skipCache: true }
          )) as bigint;
          if (after !== 0n) {
            return formatStructuredError(
              "The withdraw transaction succeeded but the claimable balance did not clear.",
              `claimable is still ${formatEther(after)} ETH.`,
              "Do not report the refund as received. Check the transaction on the explorer.",
              false
            );
          }
          return formatReadResult(
            { withdrawnEth: formatEther(before), txHash: txResult.txHash },
            `Withdrew ${formatEther(before)} ETH`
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
