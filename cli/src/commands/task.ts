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
import { parseEther, type Address, isAddress, type Hex } from "viem";
import { readFileSync } from "node:fs";
import {
  KEY_SCHEME,
  SUBMISSION_TYPES,
  artifactHashOf,
  attestationArgs,
  encodeAttestation,
  hashStruct,
  structOf,
  submissionDomain,
} from "@covenant/shared-types";
import * as readline from "node:readline";
import { loadAbi, CONTRACTS } from "../config.js";
import { getAccount, getPublicClient, getWalletClient } from "../config.js";
import {
  completeAsClient,
  describeCompletionGate,
  printCompletionRefusal,
  readVerdictState,
} from "./verify.js";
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
import { requireTaskId } from "../lib/clientErrors.js";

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
  const id = requireTaskId(taskId);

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
  const id = requireTaskId(taskId);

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

async function submit(
  taskId: string,
  opts: { repo: string; commit: string; tree: string; key: string; path?: string }
): Promise<void> {
  const id = requireTaskId(taskId);
  const account = getAccount();
  if (!account) throw new Error("No PRIVATE_KEY configured — a submission is signed by the worker");

  await preWriteGuard(`Submit deliverable for task #${id}.`, "0");

  // The attestation is the record: the commit, the repository and the tree that
  // will be scored, signed by the worker. The escrow stores its hash and emits it,
  // so a verifier on another machine can check the whole thing from the chain.
  const keyText = readFileSync(opts.key, "utf-8").trim();
  if (!keyText) throw new Error(`${opts.key} is empty`);
  const keyMaterial = ("0x" + Buffer.from(keyText, "utf-8").toString("hex")) as Hex;
  const keyScheme = keyText.includes("BEGIN PGP") ? KEY_SCHEME.openpgp : KEY_SCHEME.ssh;

  const publicClient = getPublicClient();
  const wallet = getWalletClient();
  if (!wallet) throw new Error("No wallet client available");

  const chainId = Number(await publicClient.getChainId());
  const path = opts.path ?? "";
  const struct = structOf({
    taskId: BigInt(id),
    chainId,
    escrow: CONTRACTS.CovenantEscrow,
    worker: account.address,
    repoUrl: opts.repo,
    commit: opts.commit,
    path,
    tree: artifactHashOf(opts.tree),
    keyMaterial,
    keyScheme,
  });
  const workerSignature = await wallet.signTypedData({
    account,
    domain: submissionDomain(struct.chainId, struct.escrow),
    types: SUBMISSION_TYPES,
    primaryType: "Submission",
    message: {
      version: struct.version,
      taskId: struct.taskId,
      chainId: BigInt(struct.chainId),
      escrow: struct.escrow,
      worker: struct.worker,
      commit: struct.commit,
      repoHash: struct.repoHash,
      pathHash: struct.pathHash,
      artifactHash: struct.artifactHash,
      keyFingerprint: struct.keyFingerprint,
      keyScheme: struct.keyScheme,
      issuedAt: struct.issuedAt,
    },
  });
  const attestation = encodeAttestation({ struct, repoUrl: opts.repo, path, keyMaterial, workerSignature });
  const args = attestationArgs(attestation);

  printHeader("Submitting Work");
  printField("Task ID", String(id));
  printField("Repository", opts.repo);
  printField("Commit", opts.commit);
  printField("Path", path || "(whole repository)");
  printField("Commit key", keyScheme === KEY_SCHEME.openpgp ? "OpenPGP" : "SSH");
  printField("Attestation", hashStruct(args.struct));

  const result = await writeContract(
    CONTRACTS.CovenantEscrow,
    ABI,
    "submitWork",
    [BigInt(id), args.struct, args.repoUrl, args.path, args.keyMaterial, args.workerSignature]
  );

  printSuccess(`Work submitted — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// complete
// ──────────────────────────────────────────────────────────────

async function complete(taskId: string): Promise<void> {
  const id = requireTaskId(taskId);

  // completeTask recovers the client's signature over the completion digest and
  // rejects anything else. Sending "0x" therefore always reverted, with no hint
  // about why. Check the gate first and explain it; if this wallet can sign a
  // passing verdict, do that instead of failing.
  const account = getAccount();
  const state = await readVerdictState(BigInt(id));
  const check = describeCompletionGate(state, account?.address ?? null, BigInt(id));

  if (!check.ok) {
    printCompletionRefusal(check);
    throw new Error(check.reason ?? "Cannot complete this task");
  }

  await preWriteGuard(`Complete task #${id} and release payment.`, "0");
  await completeAsClient(BigInt(id));
}

// ──────────────────────────────────────────────────────────────
// cancel
// ──────────────────────────────────────────────────────────────

async function cancel(taskId: string): Promise<void> {
  const id = requireTaskId(taskId);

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
  const id = requireTaskId(taskId);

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
  const id = requireTaskId(taskId);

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
    .description("Submit a deliverable: the commit, its repository and the tree that will be scored")
    .requiredOption("--repo <url>", "HTTPS clone URL of the repository")
    .requiredOption("--commit <sha>", "The commit that was delivered (40 hex characters)")
    .requiredOption("--tree <sha>", "Tree id at commit:path — git rev-parse <commit>:<path>")
    .requiredOption("--key <path>", "The public key that signed the commit (SSH or armored OpenPGP)")
    .option("--path <subdir>", "Subtree that was delivered, for a monorepo")
    .action(async (id, opts) => {
      try {
        await submit(id, opts);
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
