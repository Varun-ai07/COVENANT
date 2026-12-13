/**
 * covenant task — CovenantEscrow subcommands.
 *
 *   create   — create a task
 *   fund     — fund a created task
 *   get      — read task details by ID
 *   submit   — submit deliverable hash
 *   complete — complete a task (client confirms)
 *   cancel   — cancel a task
 *   dispute  — dispute a task
 *   fail     — fail a task
 */
import { Command } from "commander";
import { parseEther, type Address, isAddress } from "viem";
import * as readline from "node:readline";
import { loadAbi, CONTRACTS } from "../config.js";
import { getAccount } from "../config.js";
import { describeCompletionGate, printCompletionRefusal, submitVerdict } from "./verify.js";
import {
  readContract,
  writeContract,
  preWriteGuard,
  decodeTaskRecord,
  type TaskRecord,
  printHeader,
  printField,
  printSuccess,
  shortAddr,
  toEth,
  toDate,
  TASK_STATUS,
  handleError,
} from "../utils.js";

const ABI = loadAbi("CovenantEscrow");

/**
 * Deadline input → unix seconds.
 *
 * Accepts a unix timestamp ("1735689600") or a calendar date ("2026-12-20",
 * "2026-12-20T18:00:00Z"). `new Date()` is only used for the date form: parsing
 * "2026-12-20" with parseInt() yielded the year 2026, which the contract read as
 * a deadline in 1970 and rejected with DeadlineTooSoon.
 */
export function parseDeadline(input: string, nowSeconds = Math.floor(Date.now() / 1000)): number {
  const trimmed = input.trim();
  if (trimmed === "") throw new Error("Deadline is required");

  if (/^\d+$/.test(trimmed)) {
    const asSeconds = Number(trimmed);
    if (!Number.isSafeInteger(asSeconds) || asSeconds <= 0) {
      throw new Error(`Invalid unix timestamp: ${input}`);
    }
    return asSeconds;
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    throw new Error(
      `Invalid deadline: ${input}. Use a unix timestamp (seconds) or an ISO date such as 2026-12-20.`
    );
  }
  const asSeconds = Math.floor(parsedMs / 1000);
  if (asSeconds <= nowSeconds) {
    throw new Error(
      `Deadline ${trimmed} is in the past (${new Date(asSeconds * 1000).toISOString()}).`
    );
  }
  return asSeconds;
}

// ── Interactive prompt helpers ─────────────────────────────────

function promptUser(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// ──────────────────────────────────────────────────────────────
// create
// ──────────────────────────────────────────────────────────────

async function create(
  worker: string,
  payment: string,
  deadline: string,
  metaHash: string
): Promise<void> {
  // Interactive prompts for missing args
  if (!worker) {
    worker = await promptUser("  Enter worker address (0x...): ");
  }
  if (!isAddress(worker)) throw new Error(`Invalid worker address: ${worker}`);

  if (!payment) {
    payment = await promptUser("  Enter payment amount (ETH): ");
  }

  if (!deadline) {
    deadline = await promptUser("  Enter deadline (YYYY-MM-DD or Unix timestamp): ");
  }

  const amountWei = parseEther(payment);
  const deadlineNum = parseDeadline(deadline);

  await preWriteGuard(
    `Create a task for worker ${shortAddr(worker)} with ${payment} ETH payment.`,
    payment
  );

  printHeader("Creating Task");
  printField("Worker", shortAddr(worker));
  printField("Payment", `${payment} ETH`);
  printField("Deadline", toDate(deadlineNum));
  printField("Meta Hash", metaHash);

  // V5 createTask is payable and funds the task in the same call: without the
  // value the contract reverts InsufficientValue after the guard already told
  // the user their 0.1 ETH would be spent.
  const result = await writeContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "createTask",
    [worker as Address, amountWei, BigInt(deadlineNum), metaHash as `0x${string}`],
    amountWei
  );

  printSuccess(`Task created — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// fund
// ──────────────────────────────────────────────────────────────

async function fund(taskId: string, payment: string): Promise<void> {
  const id = parseInt(taskId, 10);
  if (isNaN(id) || id < 0) throw new Error("Task ID must be a non-negative integer");

  const amountWei = parseEther(payment);

  await preWriteGuard(
    `Fund task #${id} with ${payment} ETH.`,
    payment
  );

  printHeader("Funding Task");
  printField("Task ID", String(id));
  printField("Amount", `${payment} ETH`);

  const result = await writeContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "fundTask",
    [BigInt(id)],
    amountWei
  );

  printSuccess(`Task funded — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// get
// ──────────────────────────────────────────────────────────────

async function get(taskId: string): Promise<void> {
  const id = parseInt(taskId, 10);
  if (isNaN(id) || id < 0) throw new Error("Task ID must be a non-negative integer");

  const data = (await readContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "getTask",
    [BigInt(id)]
  ));

  printHeader(`Task #${id}`);

  const task = decodeTaskRecord(data);
  if (!task) {
    printField("Result", "No task with that id");
    return;
  }

  printTaskRecord(task);
}

/** Print a task record. Exported so tests can assert the values shown. */
export function printTaskRecord(task: TaskRecord): void {
  printField("Client", task.client ? shortAddr(task.client) : "—");
  printField("Worker", task.worker ? shortAddr(task.worker) : "—");
  printField("Amount", toEth(task.amount));
  printField("Deadline", toDate(task.deadline));
  printField("Status", TASK_STATUS[task.status] ?? `Unknown(${task.status})`);
  printField("Disputes", String(task.disputeCount));
  printField("Meta Hash", task.metaHash || "—");
}

// ──────────────────────────────────────────────────────────────
// submit
// ──────────────────────────────────────────────────────────────

async function submit(taskId: string, deliverable: string): Promise<void> {
  const id = parseInt(taskId, 10);
  if (isNaN(id) || id < 0) throw new Error("Task ID must be a non-negative integer");

  await preWriteGuard(
    `Submit deliverable for task #${id}.`,
    "0"
  );

  printHeader("Submitting Work");
  printField("Task ID", String(id));
  printField("Deliverable Hash", deliverable);

  const result = await writeContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "submitWork",
    [BigInt(id), deliverable as `0x${string}`]
  );

  printSuccess(`Work submitted — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// complete
// ──────────────────────────────────────────────────────────────

async function complete(taskId: string): Promise<void> {
  const id = parseInt(taskId, 10);
  if (isNaN(id) || id < 0) throw new Error("Task ID must be a non-negative integer");

  // completeTask recovers the client's signature over the completion digest and
  // rejects anything else. Sending "0x" therefore always reverted, with no hint
  // about why. Check the gate first and explain it; if this wallet can sign a
  // passing verdict, do that instead of failing.
  const account = getAccount();
  const task = decodeTaskRecord(
    await readContract(CONTRACTS.CovenantEscrow, ABI, "getTask", [BigInt(id)])
  );
  const check = describeCompletionGate(task, account?.address ?? null, BigInt(id));

  if (!check.ok) {
    printCompletionRefusal(check);
    printField("Instead", `covenant verify submit --task ${id}`);
    throw new Error(check.reason ?? "Cannot complete this task");
  }

  await submitVerdict(BigInt(id));
}

// ──────────────────────────────────────────────────────────────
// cancel
// ──────────────────────────────────────────────────────────────

async function cancel(taskId: string): Promise<void> {
  const id = parseInt(taskId, 10);
  if (isNaN(id) || id < 0) throw new Error("Task ID must be a non-negative integer");

  await preWriteGuard(
    `Cancel task #${id}.`,
    "0"
  );

  printHeader("Cancelling Task");
  printField("Task ID", String(id));

  const result = await writeContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "cancelTask",
    [BigInt(id)]
  );

  printSuccess(`Task cancelled — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// dispute
// ──────────────────────────────────────────────────────────────

async function dispute(taskId: string): Promise<void> {
  const id = parseInt(taskId, 10);
  if (isNaN(id) || id < 0) throw new Error("Task ID must be a non-negative integer");

  await preWriteGuard(
    `Dispute task #${id}. This will lock funds in escrow.`,
    "0"
  );

  printHeader("Disputing Task");
  printField("Task ID", String(id));

  const result = await writeContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "disputeTask",
    [BigInt(id)]
  );

  printSuccess(`Task disputed — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// fail
// ──────────────────────────────────────────────────────────────

async function fail(taskId: string, reason: string): Promise<void> {
  const id = parseInt(taskId, 10);
  if (isNaN(id) || id < 0) throw new Error("Task ID must be a non-negative integer");

  await preWriteGuard(
    `Mark task #${id} as failed.`,
    "0"
  );

  printHeader("Failing Task");
  printField("Task ID", String(id));
  printField("Reason", reason);

  const result = await writeContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "failTask",
    [BigInt(id), reason as `0x${string}`]
  );

  printSuccess(`Task failed — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// taskCount
// ──────────────────────────────────────────────────────────────

async function taskCount(): Promise<void> {
  const count = (await readContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "taskCount",
    []
  )) as bigint;

  printHeader("Task Count");
  printField("Total", String(count));
}

// ──────────────────────────────────────────────────────────────
// Command registration
// ──────────────────────────────────────────────────────────────

export function registerTaskCommand(parent: Command): void {
  const task = parent.command("task").description("Task escrow operations (CovenantEscrow)");

  task
    .command("create")
    .description("Create a new task (must fund separately)")
    .option("--worker <addr>", "Worker agent's Ethereum address")
    .option("--amount <eth>", "Payment amount in ETH")
    .option("--deadline <ts>", "Unix timestamp (seconds) or a date such as 2026-12-20")
    .option("--meta <hash>", "Metadata hash (bytes32)")
    .action(async (opts) => {
      try {
        await create(opts.worker || "", opts.amount || "", opts.deadline || "", opts.meta || "0x");
      } catch (e) {
        handleError(e);
      }
    });

  task
    .command("fund <id>")
    .description("Fund a created task")
    .requiredOption("--amount <eth>", "Amount to fund in ETH")
    .action(async (id, opts) => {
      try {
        await fund(id, opts.amount);
      } catch (e) {
        handleError(e);
      }
    });

  task
    .command("get <id>")
    .description("Get task details by numeric ID")
    .action(async (id) => {
      try {
        await get(id);
      } catch (e) {
        handleError(e);
      }
    });

  task
    .command("submit <id>")
    .description("Submit deliverable for a task")
    .requiredOption("--hash <deliverableHash>", "Deliverable hash (bytes32)")
    .action(async (id, opts) => {
      try {
        await submit(id, opts.hash);
      } catch (e) {
        handleError(e);
      }
    });

  task
    .command("complete <id>")
    .description("Complete a task (client confirms)")
    .action(async (id) => {
      try {
        await complete(id);
      } catch (e) {
        handleError(e);
      }
    });

  task
    .command("cancel <id>")
    .description("Cancel a task")
    .action(async (id) => {
      try {
        await cancel(id);
      } catch (e) {
        handleError(e);
      }
    });

  task
    .command("dispute <id>")
    .description("Dispute a task")
    .action(async (id) => {
      try {
        await dispute(id);
      } catch (e) {
        handleError(e);
      }
    });

  task
    .command("fail <id>")
    .description("Mark a task as failed")
    .requiredOption("--reason <hash>", "Failure reason hash (bytes32)")
    .action(async (id, opts) => {
      try {
        await fail(id, opts.reason);
      } catch (e) {
        handleError(e);
      }
    });

  task
    .command("count")
    .description("Get total task count")
    .action(async () => {
      try {
        await taskCount();
      } catch (e) {
        handleError(e);
      }
    });
}
