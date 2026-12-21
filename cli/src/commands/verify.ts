/**
 * covenant verify — the verifier's quality verdict, and the client's release.
 *
 * Since V5.1 (fix/thesis) CovenantEscrow releases escrow only when it holds a
 * verdict signed by its `verifier` address whose score is at or above
 * `verificationThreshold`. Two signatures are involved and they are not the same
 * thing:
 *
 *   1. the verdict — EIP-712, signed by the VERIFIER, over
 *      Verdict(uint256 taskId, address worker, bytes32 deliverableHash,
 *              uint16 score, uint256 nonce, uint64 issuedAt)
 *      domain { name: "CovenantEscrow", version: "5", chainId, verifyingContract }
 *      `deliverableHash` is the task's current metaHash and `nonce` must be
 *      strictly greater than verdictNonce[taskId].
 *
 *   2. the client approval — EIP-191 over
 *      keccak256(abi.encodePacked(taskId, block.chainid, address(this))),
 *      signed by the CLIENT, which is what completeTask still checks.
 *
 * Both shapes live here, in one file, and both are read from the deployed
 * contract (threshold, verifier, nonce) rather than assumed.
 */
import { Command } from "commander";
import {
  encodePacked,
  keccak256,
  hashTypedData,
  type Address,
  type Hex,
} from "viem";
import { loadAbi, CONTRACTS, CHAIN, getAccount, getWalletClient } from "../config.js";
import { readVerdictRecord } from "../verdict.js";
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
  printInfo,
  shortAddr,
  toDate,
  toEth,
  TASK_STATUS,
  handleError,
} from "../utils.js";

const ABI = loadAbi("CovenantEscrow");

/** TaskStatus.Submitted — the only state submitVerdict and completeTask accept. */
export const STATUS_SUBMITTED = 3;

export const VERDICT_DOMAIN_NAME = "CovenantEscrow";
export const VERDICT_DOMAIN_VERSION = "5";

/** Mirrors CovenantEscrow.VERDICT_TYPEHASH, field for field. */
export const VERDICT_TYPES = {
  Verdict: [
    { name: "taskId", type: "uint256" },
    { name: "worker", type: "address" },
    { name: "deliverableHash", type: "bytes32" },
    { name: "score", type: "uint16" },
    { name: "nonce", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
  ],
} as const;

export interface VerdictInput {
  taskId: bigint;
  worker: Address;
  deliverableHash: Hex;
  score: number;
  nonce: bigint;
  issuedAt: bigint;
}

export function verdictDomain(chainId: number, escrow: Address) {
  return {
    name: VERDICT_DOMAIN_NAME,
    version: VERDICT_DOMAIN_VERSION,
    chainId,
    verifyingContract: escrow,
  } as const;
}

/** The EIP-712 digest the escrow recovers the verifier from. */
export function verdictDigest(input: VerdictInput, chainId: number, escrow: Address): Hex {
  return hashTypedData({
    domain: verdictDomain(chainId, escrow),
    types: VERDICT_TYPES,
    primaryType: "Verdict",
    message: {
      taskId: input.taskId,
      worker: input.worker,
      deliverableHash: input.deliverableHash,
      score: input.score,
      nonce: input.nonce,
      issuedAt: input.issuedAt,
    },
  });
}

/**
 * The bytes32 the client signs to approve the release.
 *
 * Mirrors `keccak256(abi.encodePacked(taskId, block.chainid, address(this)))` in
 * completeTask, which is then read as an EIP-191 personal message (signMessage
 * applies that prefix, matching toEthSignedMessageHash).
 */
export function clientApprovalDigest(
  taskId: bigint,
  chainId: number,
  escrow: Address
): Hex {
  return keccak256(
    encodePacked(["uint256", "uint256", "address"], [taskId, BigInt(chainId), escrow])
  );
}

/** Clamp a score to the range the contract accepts. */
export function clampScore(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score)));
}

export interface ChainVerdict {
  score: number;
  issuedAt: number;
  nonce: bigint;
  deliverableHash: string;
}

export interface VerdictState {
  task: TaskRecord | null;
  threshold: number;
  verifier: string;
  nonce: bigint;
  verdict: ChainVerdict | null;
  /** True only when the recorded verdict matches the current deliverable and clears the threshold. */
  passing: boolean;
}

/** Everything the verdict gate depends on, read from the contract. */
export async function readVerdictState(taskId: bigint): Promise<VerdictState> {
  const escrow = CONTRACTS.CovenantEscrow;
  const [rawTask, threshold, verifier, nonce, rawVerdict, passing] = await Promise.all([
    readContract(escrow, ABI, "getTask", [taskId]),
    readContract(escrow, ABI, "verificationThreshold", []),
    readContract(escrow, ABI, "verifier", []),
    readContract(escrow, ABI, "verdictNonce", [taskId]),
    // Not through the shipped ABI: getVerdict answers five words on the escrow
    // deployed today and six once the queued upgrade executes, and an ABI can only
    // describe one of them. See verdict.ts.
    readVerdictRecord(escrow, taskId),
    readContract(escrow, ABI, "hasPassingVerdict", [taskId]),
  ]);

  const v = rawVerdict;
  const score = v.score;
  const issuedAt = Number(v.issuedAt);
  const verdict: ChainVerdict | null =
    score === 0 && issuedAt === 0 && v.deliverableHash.match(/^0x0+$/)
      ? null
      : {
          score,
          issuedAt,
          nonce: v.nonce,
          deliverableHash: v.deliverableHash,
        };

  return {
    task: decodeTaskRecord(rawTask),
    threshold: Number(threshold),
    verifier: String(verifier),
    nonce: BigInt(nonce as bigint),
    verdict,
    passing: Boolean(passing),
  };
}

export interface CompletionCheck {
  ok: boolean;
  /** Why the wallet cannot complete this task, in plain words. */
  reason?: string;
  /** What to do instead. */
  next?: string;
}

/**
 * Decide whether a completion can go through, without touching the chain.
 *
 * Exported so the refusal text is testable. The verdict is checked first because
 * it is the piece a CLI user cannot produce alone: it needs the verifier's key.
 */
export function describeCompletionGate(
  state: VerdictState,
  account: Address | null,
  taskId: bigint
): CompletionCheck {
  const { task, threshold, verdict, passing } = state;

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
      reason: `Task #${taskId} is ${label}, not Submitted, so there is nothing to release yet.`,
      next:
        task.status === 2
          ? "The worker still has to submit work: `covenant task submit <id> --hash <deliverable>`."
          : "Only a Submitted task can be completed. `covenant task get <id>` shows where it stands.",
    };
  }

  if (!verdict) {
    return {
      ok: false,
      reason: `Task #${taskId} has no verifier verdict, and the escrow releases nothing without one.`,
      next: `A holder of the verifier key runs \`covenant verify submit --task ${taskId} --score <0-100>\`.`,
    };
  }

  if (verdict.deliverableHash.toLowerCase() !== task.metaHash.toLowerCase()) {
    return {
      ok: false,
      reason: `The verdict on task #${taskId} is for a different deliverable (${verdict.deliverableHash}) than the one submitted (${task.metaHash}).`,
      next: `Ask the verifier for a fresh verdict on the current submission: \`covenant verify submit --task ${taskId} --score <0-100>\`.`,
    };
  }

  if (verdict.score < threshold || !passing) {
    return {
      ok: false,
      reason: `Task #${taskId} scored ${verdict.score}/100 and the escrow requires ${threshold}. The escrow will not release on a failing verdict.`,
      next: "A failing verdict settles through arbitration (`covenant arbitration ...`), or the worker improves the deliverable and the verifier issues a new verdict.",
    };
  }

  if (!account) {
    return {
      ok: false,
      reason: "No wallet is configured, so the client approval cannot be signed.",
      next: "Set PRIVATE_KEY to the task client's key.",
    };
  }

  if (task.client.toLowerCase() !== account.toLowerCase()) {
    return {
      ok: false,
      reason: `The verdict passes (${verdict.score}/100), but this wallet (${shortAddr(account)}) is not the client of task #${taskId} (${shortAddr(task.client)}).`,
      next: `The client must release it: PRIVATE_KEY=<client key> covenant task complete ${taskId}`,
    };
  }

  return { ok: true };
}

/** Print a gate refusal. */
export function printCompletionRefusal(check: CompletionCheck): void {
  printHeader("Cannot Complete Task");
  printField("Reason", check.reason ?? "unknown");
  if (check.next) printField("Next", check.next);
}

/**
 * Sign the client approval and call completeTask.
 * The verdict must already be on chain; the gate has been checked by the caller.
 */
export async function completeAsClient(taskId: bigint): Promise<void> {
  const account = getAccount();
  const wallet = getWalletClient();
  if (!account || !wallet) throw new Error("No PRIVATE_KEY configured — cannot sign the client approval");

  const digest = clientApprovalDigest(taskId, CHAIN.id as number, CONTRACTS.CovenantEscrow);
  const signature = await wallet.signMessage({ account, message: { raw: digest } });

  const result = await writeContract(CONTRACTS.CovenantEscrow, ABI, "completeTask", [
    taskId,
    signature,
  ]);
  printSuccess(`Task #${taskId} completed — block ${result.blockNumber}`);
}

/**
 * Sign a verdict as the verifier, submit it, and complete if this wallet is also
 * the client.
 */
export async function submitVerdict(
  taskId: bigint,
  opts: { score?: string; deliverable?: string } = {}
): Promise<void> {
  const account = getAccount();
  const state = await readVerdictState(taskId);
  const { task, threshold, verifier } = state;

  if (!task) throw new Error(`There is no task #${taskId} on this escrow`);
  if (task.status !== STATUS_SUBMITTED) {
    const label = TASK_STATUS[task.status] ?? `Unknown(${task.status})`;
    throw new Error(`Task #${taskId} is ${label}; submitVerdict only accepts a Submitted task`);
  }
  if (!account) throw new Error("No PRIVATE_KEY configured — the verdict has to be signed");

  if (verifier === "0x0000000000000000000000000000000000000000") {
    throw new Error(
      "The escrow has no verifier set, so no verdict can be accepted. The owner must call setVerifier first."
    );
  }
  if (account.address.toLowerCase() !== verifier.toLowerCase()) {
    throw new Error(
      `This wallet (${shortAddr(account.address)}) is not the escrow verifier (${shortAddr(verifier)}); the verdict must be signed by the verifier.`
    );
  }

  if (opts.score === undefined) throw new Error("--score is required (0-100)");
  const score = clampScore(Number(opts.score));
  if (Number.isNaN(Number(opts.score))) throw new Error(`--score must be a number, got ${opts.score}`);
  if (score < threshold) {
    throw new Error(
      `Score ${score} is below the escrow's verificationThreshold of ${threshold}. ` +
        `A verdict that low is recorded but can never release escrow; a failing result settles through arbitration instead.`
    );
  }

  const deliverable = (opts.deliverable ?? task.metaHash) as Hex;
  if (deliverable.toLowerCase() !== task.metaHash.toLowerCase()) {
    throw new Error(
      `The verdict must bind the deliverable that is on the task (${task.metaHash}), not ${deliverable}.`
    );
  }

  const nonce = state.nonce + 1n;
  const issuedAt = BigInt(Math.floor(Date.now() / 1000));
  const input: VerdictInput = {
    taskId,
    worker: task.worker as Address,
    deliverableHash: deliverable,
    score,
    nonce,
    issuedAt,
  };

  const wallet = getWalletClient();
  if (!wallet) throw new Error("No PRIVATE_KEY configured — cannot sign the verdict");
  const signature = await wallet.signTypedData({
    account,
    domain: verdictDomain(CHAIN.id as number, CONTRACTS.CovenantEscrow),
    types: VERDICT_TYPES,
    primaryType: "Verdict",
    message: {
      taskId,
      worker: task.worker as Address,
      deliverableHash: deliverable,
      score,
      nonce,
      issuedAt,
    },
  });

  await preWriteGuard(`Submit a ${score}/100 verdict for task #${taskId} (no funds move).`, "0");

  printHeader(`Verifier Verdict — Task #${taskId}`);
  printField("Verifier", shortAddr(verifier));
  printField("Worker", shortAddr(task.worker));
  printField("Deliverable", deliverable);
  printField("Score", `${score}/100 (threshold ${threshold})`);
  printField("Nonce", String(nonce));
  printField("Issued At", toDate(issuedAt));
  printField("Digest", verdictDigest(input, CHAIN.id as number, CONTRACTS.CovenantEscrow));

  const result = await writeContract(CONTRACTS.CovenantEscrow, ABI, "submitVerdict", [
    taskId,
    score,
    nonce,
    issuedAt,
    signature,
  ]);
  printSuccess(`Verdict recorded — block ${result.blockNumber}`);

  const after = await readVerdictState(taskId);
  printField("Passing", after.passing ? "yes" : "no");
  if (!after.passing) {
    printWarning("The contract does not consider this a passing verdict; escrow stays locked.");
    return;
  }

  const check = describeCompletionGate(after, account.address, taskId);
  if (check.ok) {
    printInfo("This wallet is also the client — releasing the escrow.");
    await preWriteGuard(`Complete task #${taskId} and release ${toEth(after.task!.amount)} to the worker.`, "0");
    await completeAsClient(taskId);
  } else {
    printInfo(check.reason ?? "The client still has to release the escrow.");
    printField("Next", check.next ?? `covenant task complete ${taskId}`);
  }
}

// ──────────────────────────────────────────────────────────────
// Command registration
// ──────────────────────────────────────────────────────────────

export function registerVerifyCommand(parent: Command): void {
  const verify = parent
    .command("verify")
    .description("Verifier verdicts and the client's release");

  verify
    .command("submit")
    .description("Sign and submit a verifier verdict for a Submitted task")
    .requiredOption("--task <id>", "Task id")
    .requiredOption("--score <n>", "Verdict score, 0-100 (must clear the on-chain threshold)")
    .option("--deliverable <hash>", "Deliverable hash the verdict binds (defaults to the task's)")
    .action(async (opts) => {
      try {
        const id = parseInt(opts.task, 10);
        if (isNaN(id) || id < 0) throw new Error("Task id must be a non-negative integer");
        await submitVerdict(BigInt(id), { score: opts.score, deliverable: opts.deliverable });
      } catch (e) {
        handleError(e);
      }
    });

  verify
    .command("check <id>")
    .description("Show the verdict, the threshold and what is still missing")
    .action(async (id: string) => {
      try {
        const taskId = BigInt(parseInt(id, 10));
        const account = getAccount();
        const state = await readVerdictState(taskId);

        printHeader(`Verdict — Task #${id}`);
        if (state.task) {
          printField("Status", TASK_STATUS[state.task.status] ?? `Unknown(${state.task.status})`);
          printField("Client", shortAddr(state.task.client));
          printField("Worker", shortAddr(state.task.worker));
          printField("Amount", toEth(state.task.amount));
          printField("Deliverable", state.task.metaHash || "—");
        }
        printField("Verifier", shortAddr(state.verifier));
        printField("Threshold", String(state.threshold));
        printField(
          "Verdict score",
          state.verdict ? `${state.verdict.score}/100 (nonce ${state.verdict.nonce})` : "none recorded"
        );
        printField("Passing", state.passing ? "yes" : "no");

        const check = describeCompletionGate(state, account?.address ?? null, taskId);
        if (check.ok) {
          printField("Next", `covenant task complete ${id}`);
        } else {
          printField("Missing", check.reason ?? "—");
          if (check.next) printField("Next", check.next);
          process.exitCode = 1;
        }
      } catch (e) {
        handleError(e);
      }
    });
}
