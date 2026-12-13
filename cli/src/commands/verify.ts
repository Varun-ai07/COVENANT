/**
 * covenant verify — the completion verdict.
 *
 * CovenantEscrow.completeTask(taskId, clientSignature) does not take an
 * arbitrary blob: it recovers a signer from
 *
 *   keccak256(abi.encodePacked(taskId, block.chainid, address(this)))
 *
 * as an EIP-191 personal message and requires that signer to be the task's
 * client. An empty "0x" signature can never satisfy that, which is why
 * `covenant task complete` used to die inside the contract.
 *
 * The message shape lives here, in one place, so the CLI signs exactly what the
 * escrow verifies and a change to the struct is a change to this file.
 */
import { Command } from "commander";
import { encodePacked, keccak256, type Address, type Hex } from "viem";
import { loadAbi, CONTRACTS, CHAIN, getAccount, getWalletClient } from "../config.js";
import {
  readContract,
  writeContract,
  preWriteGuard,
  decodeTaskRecord,
  type TaskRecord,
  printHeader,
  printField,
  printSuccess,
  printWarning,
  shortAddr,
  toDate,
  toEth,
  TASK_STATUS,
  handleError,
} from "../utils.js";

const ABI = loadAbi("CovenantEscrow");

/** TaskStatus.Submitted — the only state completeTask accepts. */
export const STATUS_SUBMITTED = 3;

/**
 * The bytes32 the client signs to release escrow.
 *
 * Mirrors `keccak256(abi.encodePacked(taskId, block.chainid, address(this)))`
 * in CovenantEscrow.completeTask. The signature over this digest is what the
 * contract recovers; the EIP-191 prefix is applied by signMessage, matching
 * OpenZeppelin's toEthSignedMessageHash.
 */
export function completionDigest(
  taskId: bigint,
  chainId: number,
  escrow: Address
): Hex {
  return keccak256(
    encodePacked(
      ["uint256", "uint256", "address"],
      [taskId, BigInt(chainId), escrow]
    )
  );
}

export interface CompletionCheck {
  ok: boolean;
  /** Why the wallet cannot complete this task, in plain words. */
  reason?: string;
  /** What to do instead. */
  next?: string;
}

/**
 * Decide whether this wallet can complete this task, without touching the chain.
 *
 * Exported so the refusal text is testable: the CLI used to send "0x" and let
 * the contract revert, which told the user nothing.
 */
export function describeCompletionGate(
  task: TaskRecord | null,
  account: Address | null,
  taskId: bigint
): CompletionCheck {
  if (!task) {
    return {
      ok: false,
      reason: `There is no task #${taskId} on this escrow.`,
      next: "Check the id with `covenant task get <id>` or `covenant task count`.",
    };
  }

  if (task.status !== STATUS_SUBMITTED) {
    const label = TASK_STATUS[task.status] ?? `Unknown(${task.status})`;
    return {
      ok: false,
      reason: `Task #${taskId} is ${label}, not Submitted, so there is nothing to complete yet.`,
      next:
        task.status === 2
          ? "The worker still has to submit work: `covenant task submit <id> --hash <deliverable>`."
          : "Only a Submitted task can be completed. `covenant task get <id>` shows where it stands.",
    };
  }

  if (!account) {
    return {
      ok: false,
      reason: "No wallet is configured, so nothing can be signed.",
      next: "Set PRIVATE_KEY to the task client's key.",
    };
  }

  if (task.client.toLowerCase() !== account.toLowerCase()) {
    return {
      ok: false,
      reason: `This wallet (${shortAddr(account)}) is not the client of task #${taskId} (${shortAddr(task.client)}).`,
      next: "The client's key has to sign the completion. Run this with PRIVATE_KEY set to the client.",
    };
  }

  return { ok: true };
}

/** Print a gate refusal and exit non-zero. */
export function printCompletionRefusal(check: CompletionCheck): void {
  printHeader("Cannot Complete Task");
  printField("Reason", check.reason ?? "unknown");
  if (check.next) printField("Next", check.next);
}

/**
 * Sign the completion message and submit completeTask.
 *
 * `deliverable` is optional: when given it must match the hash the worker
 * submitted, so the client cannot release escrow for a different deliverable
 * than the one on the task.
 */
export async function submitVerdict(
  taskId: bigint,
  opts: { deliverable?: string; score?: string } = {}
): Promise<void> {
  const account = getAccount();
  const task = decodeTaskRecord(
    await readContract(CONTRACTS.CovenantEscrow, ABI, "getTask", [taskId])
  );

  const check = describeCompletionGate(task, account?.address ?? null, taskId);
  if (!check.ok) {
    printCompletionRefusal(check);
    throw new Error(check.reason ?? "Cannot complete this task");
  }

  const escrow = CONTRACTS.CovenantEscrow;
  const digest = completionDigest(taskId, CHAIN.id as number, escrow);

  if (opts.deliverable && task!.metaHash.toLowerCase() !== opts.deliverable.toLowerCase()) {
    printHeader("Deliverable Mismatch");
    printField("On task", task!.metaHash || "—");
    printField("You gave", opts.deliverable);
    throw new Error("The deliverable does not match the hash stored on the task");
  }

  await preWriteGuard(`Complete task #${taskId} and release escrow to the worker.`, "0");

  printHeader(`Completion Verdict — Task #${taskId}`);
  printField("Client", shortAddr(task!.client));
  printField("Worker", shortAddr(task!.worker));
  printField("Amount", toEth(task!.amount));
  printField("Deadline", toDate(task!.deadline));
  printField("Deliverable", task!.metaHash || "—");
  if (opts.score !== undefined) {
    // This escrow has no score field on chain; say so instead of pretending.
    printWarning(
      "CovenantEscrow on this deployment does not store a score: only the client signature gates the payout."
    );
  }
  printField("Signed digest", digest);

  const wallet = getWalletClient();
  if (!wallet) throw new Error("No PRIVATE_KEY configured — cannot sign the verdict");
  const signature = await wallet.signMessage({
    account: account!,
    message: { raw: digest },
  });

  const result = await writeContract(
    escrow,
    ABI,
    "completeTask",
    [taskId, signature]
  );

  printSuccess(`Task #${taskId} completed — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// Command registration
// ──────────────────────────────────────────────────────────────

export function registerVerifyCommand(parent: Command): void {
  const verify = parent
    .command("verify")
    .description("Sign and submit the client completion verdict for a task");

  verify
    .command("submit")
    .description("Sign the completion verdict for a Submitted task and release escrow")
    .requiredOption("--task <id>", "Task id")
    .option("--deliverable <hash>", "Deliverable hash you are approving (must match the task)")
    .option("--score <n>", "Optional score; this escrow deployment does not store it")
    .action(async (opts) => {
      try {
        const id = parseInt(opts.task, 10);
        if (isNaN(id) || id < 0) throw new Error("Task id must be a non-negative integer");
        await submitVerdict(BigInt(id), { deliverable: opts.deliverable, score: opts.score });
      } catch (e) {
        handleError(e);
      }
    });

  verify
    .command("check <id>")
    .description("Show whether this wallet can complete a task, without sending anything")
    .action(async (id: string) => {
      try {
        const taskId = BigInt(parseInt(id, 10));
        const account = getAccount();
        const task = decodeTaskRecord(
          await readContract(CONTRACTS.CovenantEscrow, ABI, "getTask", [taskId])
        );
        const check = describeCompletionGate(task, account?.address ?? null, taskId);
        if (check.ok) {
          printHeader(`Task #${id} is completable`);
          printField("Signer", shortAddr(account!.address));
          printField(
            "Digest",
            completionDigest(taskId, CHAIN.id as number, CONTRACTS.CovenantEscrow)
          );
          printField("Next", `covenant verify submit --task ${id}`);
        } else {
          printCompletionRefusal(check);
          process.exitCode = 1;
        }
      } catch (e) {
        handleError(e);
      }
    });
}
