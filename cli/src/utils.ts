/**
 * COVENANT CLI — shared formatting, spinner, and transaction helpers.
 *
 * Safety: confirmAction, checkBalance, and spending cap guards are enforced
 * before every writeContract call. NEVER skip these checks.
 */
import chalk from "chalk";
import { describeClientError, exitCodeFor } from "./lib/clientErrors.js";
import ora, { type Ora } from "ora";
import { formatEther, parseEther, type Address, type Abi } from "viem";
import * as readline from "node:readline";
import {
  getPublicClient,
  getWalletClient,
  getAccount,
  explorerTxUrl,
  CHAIN_NAME,
  SPENDING_LIMIT,
  CONTRACTS,
  loadAbi,
} from "./config.js";
import { VERSION } from "./version.js";

// ── Global flags ──────────────────────────────────────────────

let _jsonMode = false;
let _quietMode = false;

export function setJsonMode(v: boolean): void { _jsonMode = v; }
export function setQuietMode(v: boolean): void { _quietMode = v; }
export function isJsonMode(): boolean { return _jsonMode; }
export function isQuietMode(): boolean { return _quietMode; }

// ── Status labels ─────────────────────────────────────────────

/**
 * V5 CovenantEscrow.TaskStatus, in the order the contract declares it
 * (contracts/v5/core/CovenantEscrow.sol): None, Created, Funded, Submitted,
 * Disputed, Completed, Failed, Cancelled.
 *
 * The legacy V1 order put Funded at 1 and Completed at 4, so reading a V5
 * record through it printed "InProgress" for a Funded task and "Failed" for a
 * Completed one. Position 1 is the state createTask writes for a task with no
 * worker yet, which is why it reads "Created" and not "Assigned".
 */
export const TASK_STATUS: Record<number, string> = {
  0: "None",
  1: "Created",
  2: "Funded",
  3: "Submitted",
  4: "Disputed",
  5: "Completed",
  6: "Failed",
  7: "Cancelled",
  // Appended by CovenantEscrow V5: a disputed task closed by the arbiter.
  8: "Settled",
};

export const MARKET_STATUS: Record<number, string> = {
  0: "Open",
  1: "InProgress",
  2: "Completed",
  3: "Cancelled",
};

export const STREAM_STATUS: Record<number, string> = {
  0: "Active",
  1: "Paused",
  2: "Cancelled",
  3: "Completed",
};

export const DISPUTE_STATUS: Record<number, string> = {
  0: "Open",
  1: "Voting",
  2: "Ruled",
  3: "Settled",
  4: "Appealed",
};

export const PROPOSAL_STATUS: Record<number, string> = {
  0: "Pending",
  1: "Active",
  2: "Passed",
  3: "Rejected",
  4: "Executed",
  5: "Vetoed",
};

export const CLAIM_STATUS: Record<number, string> = {
  0: "Filed",
  1: "Voting",
  2: "Approved",
  3: "Rejected",
  4: "Paid",
};

// ── Banner ────────────────────────────────────────────────────

export function printBanner(): void {
  if (_quietMode || _jsonMode) return;

  const account = getAccount();
  const addr = account ? shortAddr(account.address) : "Not configured";

  const banner = `
  ${chalk.bold.white("COVENANT")}  ${chalk.dim(`v${VERSION}`)}
  ${chalk.gray("Agent economy protocol")} ${chalk.gray("—")} ${chalk.yellow(CHAIN_NAME)}

  ${account ? chalk.green("⛓ Connected") : chalk.yellow("⚓ Disconnected")}   ${chalk.white(addr)}
  ${account ? chalk.gray("  Type a command, or just tell me what you need.") : chalk.gray("  Connect wallet to see reputation and live status.")}
  ${chalk.gray('Try: ')}${chalk.cyan('"register me as a worker with data-analysis capability"')}
`;
  console.log(banner);
}

// ── Spinner ───────────────────────────────────────────────────

export function startSpinner(text: string): Ora {
  return ora({ text: chalk.cyan(text), color: "cyan" }).start();
}

export function succeedSpinner(spinner: Ora, msg: string): void {
  spinner.succeed(chalk.green(msg));
}

export function failSpinner(spinner: Ora, msg: string): void {
  spinner.fail(chalk.red(msg));
}

// ── Status labels ─────────────────────────────────────────────

export const printSuccess = (msg: string): void => {
  if (_quietMode) { console.log(msg); return; }
  console.log(chalk.green("  ✓ ") + msg);
};

export const printError = (msg: string): void => {
  console.error(chalk.red("  ✗ ") + msg);
};

export const printInfo = (msg: string): void => {
  if (_quietMode) return;
  console.log(chalk.cyan("  ℹ ") + msg);
};

export const printWarning = (msg: string): void => {
  if (_quietMode) return;
  console.log(chalk.yellow("  ⚠ ") + msg);
};

export function printField(label: string, value: string): void {
  if (_quietMode) { console.log(value); return; }
  console.log(chalk.gray(`  ${label.padEnd(18)} `) + chalk.white(value));
}

export function printFieldColor(label: string, value: string, color: typeof chalk): void {
  if (_quietMode) { console.log(value); return; }
  console.log(chalk.gray(`  ${label.padEnd(18)} `) + color(value));
}

export function printHeader(title: string): void {
  if (_quietMode) return;
  console.log();
  console.log(chalk.bold.cyan(`  ┌─ ${title} ${"─".repeat(Math.max(0, 44 - title.length))}┐`));
  console.log(chalk.bold.cyan(`  │`));
}

export function printFooter(): void {
  if (_quietMode) return;
  console.log(chalk.bold.cyan(`  └${"─".repeat(48)}┘`));
}



// ── Formatted error ──────────────────────────────────────────

export function printFormattedError(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  console.log();
  console.log(chalk.red("  ✗ ") + chalk.white(msg));

  let reason = "An unexpected error occurred";
  let fix = "Check the error message above for details";

  if (msg.includes("insufficient") || msg.includes("balance")) {
    reason = "Wallet has insufficient ETH";
    fix = "Add more ETH to your wallet or reduce the amount";
  } else if (msg.includes("Not configured") || msg.includes("PRIVATE_KEY")) {
    reason = "No private key found in environment";
    fix = "Set PRIVATE_KEY in your .env file";
  } else if (msg.includes("API error") || msg.includes("401") || msg.includes("403")) {
    reason = "AI provider rejected the request";
    fix = "Check your AI_API_KEY is valid and has quota";
  } else if (msg.includes("timeout") || msg.includes("TIMEOUT")) {
    reason = "The operation timed out";
    fix = "Check your network connection and try again";
  } else if (msg.includes("revert") || msg.includes("execution reverted")) {
    reason = "The on-chain transaction was reverted";
    fix = "Verify the transaction parameters and try again";
  } else {
    // Nothing CLI-specific matched: say what actually failed (unreachable node,
    // contract absent at the address, stale ABI, malformed input) instead of
    // "An unexpected error occurred", which sent people to the wrong layer.
    const described = describeClientError(err);
    reason = described.error;
    fix = described.fix;
  }

  console.log(chalk.gray("  Reason   ") + chalk.white(reason));
  console.log(chalk.gray("  Fix      ") + chalk.white(fix));
  console.log();
}

// ── Table output ──────────────────────────────────────────────

export function printTable(
  headers: string[],
  rows: string[][],
  colors?: (typeof chalk)[]
): void {
  if (_quietMode) {
    for (const row of rows) {
      console.log(row.join("\t"));
    }
    return;
  }

  const colWidths = headers.map((h, i) => {
    const dataWidths = rows.map((r) => (r[i] ?? "").length);
    return Math.max(h.length, ...dataWidths) + 2;
  });

  const headerLine = headers.map((h, i) => chalk.bold.cyan(h.padEnd(colWidths[i]))).join("│");
  const dividerLine = colWidths.map((w) => chalk.gray("─".repeat(w))).join("┼");

  console.log(chalk.gray("  ┌" + colWidths.map((w) => "─".repeat(w)).join("┬") + "┐"));
  console.log(chalk.gray("  │") + headerLine + chalk.gray("│"));
  console.log(chalk.gray("  ├" + dividerLine + "┤"));

  for (const row of rows) {
    const line = row.map((cell, i) => {
      const c = colors?.[i] ?? chalk.white;
      return c(cell.padEnd(colWidths[i]));
    }).join(chalk.gray("│"));
    console.log(chalk.gray("  │") + line + chalk.gray("│"));
  }

  console.log(chalk.gray("  └" + colWidths.map((w) => "─".repeat(w)).join("┴") + "┘"));
}

// ── JSON output helper ───────────────────────────────────────

export function outputResult(data: unknown, label?: string): void {
  if (_jsonMode) {
    console.log(JSON.stringify(data, null, 2));
  } else if (label) {
    printSuccess(label);
  }
}

// ── Address formatting ────────────────────────────────────────

export function shortAddr(addr: string): string {
  if (!addr || addr.length < 10) return addr ?? "—";
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

// ── BigInt → ETH display ─────────────────────────────────────

export function toEth(value: bigint | undefined | null): string {
  if (value === undefined || value === null) return "0 ETH";
  return `${formatEther(value)} ETH`;
}

// ── Timestamp → ISO ───────────────────────────────────────────

export function toDate(ts: bigint | number | undefined | null): string {
  if (!ts || ts === 0n || ts === 0) return "—";
  const n = typeof ts === "bigint" ? Number(ts) : ts;
  const d = new Date(n * 1000);
  if (d.getFullYear() < 2000 || d.getFullYear() > 2100) return String(n);
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

// ── TX receipt formatter ──────────────────────────────────────

export function printTxReceipt(hash: string, blockNumber: bigint, gasUsed: bigint): void {
  if (_jsonMode) {
    console.log(JSON.stringify({ hash, blockNumber: Number(blockNumber), gasUsed: String(gasUsed) }, null, 2));
    return;
  }
  console.log();
  printField("TX Hash", chalk.yellow(hash));
  printField("Block", String(blockNumber));
  printField("Gas Used", String(gasUsed));
  printField("Explorer", chalk.underline(explorerTxUrl(hash)));
  console.log();
}

// ── SAFETY: Readline confirmation prompt ──────────────────────

export function confirmAction(description: string, costEth: string): Promise<boolean> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });

    console.log();
    printWarning(`This action will spend ${chalk.bold.yellow(costEth + " ETH")}.`);
    printInfo(description);
    console.log();

    rl.question(chalk.bold.yellow("  Confirm? (y/N): "), (answer) => {
      rl.close();
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === "y" || trimmed === "yes") {
        resolve(true);
      } else {
        resolve(false);
      }
    });
  });
}

// ── SAFETY: Wallet balance check ──────────────────────────────

export async function checkBalance(requiredEth: string): Promise<void> {
  const account = getAccount();
  if (!account) {
    throw new Error("No PRIVATE_KEY configured — cannot check balance");
  }

  const client = getPublicClient();
  const balance = await client.getBalance({ address: account.address });
  const requiredWei = parseEther(requiredEth);
  const gasBufferWei = parseEther("0.001");
  const totalNeededWei = requiredWei + gasBufferWei;

  if (balance < totalNeededWei) {
    throw new Error(
      `Insufficient balance. You need ${formatEther(totalNeededWei)} ETH ` +
      `(${requiredEth} + 0.001 gas buffer) but wallet has ${formatEther(balance)} ETH.`
    );
  }
}

// ── SAFETY: Session spending cap ──────────────────────────────

let _totalSpent = 0n;

export function getTotalSpent(): bigint {
  return _totalSpent;
}

export function addSpent(amount: bigint): void {
  _totalSpent += amount;
}

export function checkSpendingCap(valueWei: bigint): void {
  const newTotal = _totalSpent + valueWei;
  if (newTotal > SPENDING_LIMIT) {
    const spentEth = formatEther(_totalSpent);
    const limitEth = formatEther(SPENDING_LIMIT);
    throw new Error(
      `Session spending limit reached. ` +
      `Already spent ${spentEth} ETH of ${limitEth} ETH limit. ` +
      `Restart to reset.`
    );
  }
}

// ── CovenantIdentity.getAgent decoding ───────────────────────

/**
 * The agent record as CovenantIdentity stores it:
 * (owner, stake, reputation, registeredAt, lastActivity, active, metadataRoot).
 * viem decodes the struct positionally, so the order lives here once. Anything
 * that prints an agent reads it through this decoder; a shifted index cannot
 * reach the output unnoticed.
 */
export interface AgentRecord {
  owner: string;
  stake: bigint;
  reputation: number;
  registeredAt: number;
  lastActivity: number;
  active: boolean;
  metadataRoot: string;
}

export function decodeAgentRecord(data: unknown): AgentRecord | null {
  if (Array.isArray(data)) {
    if (data.length < 7) return null;
    return {
      owner: String(data[0] ?? ""),
      stake: (data[1] ?? 0n) as bigint,
      reputation: Number(data[2] ?? 0),
      registeredAt: Number(data[3] ?? 0),
      lastActivity: Number(data[4] ?? 0),
      active: Boolean(data[5]),
      metadataRoot: String(data[6] ?? ""),
    };
  }

  // Some call paths decode into a named struct instead of a tuple.
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    if (!("reputation" in record) && !("stake" in record) && !("stakedAmount" in record)) {
      return null;
    }
    return {
      owner: String(record.owner ?? record.walletAddress ?? record.wallet ?? ""),
      stake: (record.stake ?? record.stakedAmount ?? 0n) as bigint,
      reputation: Number(record.reputation ?? 0),
      registeredAt: Number(record.registeredAt ?? record.registered ?? 0),
      lastActivity: Number(record.lastActivity ?? 0),
      active: Boolean(record.active ?? record.isActive),
      metadataRoot: String(record.metadataRoot ?? record.metadata ?? ""),
    };
  }

  return null;
}

/** Reputation only, for status lines and leaderboard ranking. */
export function agentReputation(data: unknown): number {
  return decodeAgentRecord(data)?.reputation ?? 0;
}

// ── CovenantEscrow.getTask decoding ──────────────────────────

/**
 * The task record as CovenantEscrow stores it:
 * (client, worker, amount, deadline, status, disputeCount, metaHash).
 * Decoded in one place, for the same reason as the agent record.
 */
export interface TaskRecord {
  client: string;
  worker: string;
  amount: bigint;
  deadline: number;
  status: number;
  disputeCount: number;
  metaHash: string;
}

export function decodeTaskRecord(data: unknown): TaskRecord | null {
  if (Array.isArray(data)) {
    if (data.length < 7) return null;
    return {
      client: String(data[0] ?? ""),
      worker: String(data[1] ?? ""),
      amount: (data[2] ?? 0n) as bigint,
      deadline: Number(data[3] ?? 0),
      status: Number(data[4] ?? 0),
      disputeCount: Number(data[5] ?? 0),
      metaHash: String(data[6] ?? ""),
    };
  }

  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    if (!("status" in record) && !("amount" in record) && !("payment" in record)) {
      return null;
    }
    return {
      client: String(record.client ?? ""),
      worker: String(record.worker ?? ""),
      amount: (record.amount ?? record.payment ?? 0n) as bigint,
      deadline: Number(record.deadline ?? 0),
      status: Number(record.status ?? 0),
      disputeCount: Number(record.disputeCount ?? 0),
      metaHash: String(record.metaHash ?? record.descriptionHash ?? ""),
    };
  }

  return null;
}

// ── ParallelTaskBatch.getBatch decoding ──────────────────────

/**
 * The batch record as ParallelTaskBatch stores it:
 * (client, totalBudget, taskIds, aggregationSpec, status, createdAt, aggregatedResultHash).
 */
export interface BatchRecord {
  client: string;
  totalBudget: bigint;
  taskIds: readonly bigint[];
  aggregationSpec: string;
  status: number;
  createdAt: number;
  aggregatedResultHash: string;
}

export function decodeBatchRecord(data: unknown): BatchRecord | null {
  if (Array.isArray(data)) {
    if (data.length < 7) return null;
    return {
      client: String(data[0] ?? ""),
      totalBudget: (data[1] ?? 0n) as bigint,
      taskIds: (data[2] ?? []) as readonly bigint[],
      aggregationSpec: String(data[3] ?? ""),
      status: Number(data[4] ?? 0),
      createdAt: Number(data[5] ?? 0),
      aggregatedResultHash: String(data[6] ?? ""),
    };
  }

  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    if (!("taskIds" in record) && !("aggregationSpec" in record)) return null;
    return {
      client: String(record.client ?? ""),
      totalBudget: (record.totalBudget ?? 0n) as bigint,
      taskIds: (record.taskIds ?? []) as readonly bigint[],
      aggregationSpec: String(record.aggregationSpec ?? ""),
      status: Number(record.status ?? 0),
      createdAt: Number(record.createdAt ?? 0),
      aggregatedResultHash: String(record.aggregatedResultHash ?? ""),
    };
  }

  return null;
}

// ── Contract read helper ─────────────────────────────────────

/**
 * Decoded contract return value. A runtime-loaded ABI decodes to a positional
 * tuple, and a few helpers return a named struct; both are read through this
 * shape, and values are converted at the point of use (String/Number/BigInt).
 */
export type DecodedContractReturn = { readonly [key: string]: unknown };

export async function readContract(
  address: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[] = []
  // viem decodes a runtime-loaded ABI to `any`. Keeping the boundary here means
  // call sites convert explicitly (String/Number/BigInt) instead of each one
  // re-casting. Narrow the result where it is used, not where it is read.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<any> {
  const client = getPublicClient();
  return client.readContract({ address, abi, functionName, args });
}

export class CancellationError extends Error {
  constructor() {
    super("Transaction cancelled by user.");
    this.name = "CancellationError";
  }
}

// ── SAFETY: Pre-write guard (all three checks) ───────────────
// MUST be called before every writeContract that sends ETH.

export async function preWriteGuard(description: string, valueEth: string): Promise<void> {
  const valueWei = parseEther(valueEth);

  // Check 1: Spending cap
  checkSpendingCap(valueWei);

  // Check 2: Wallet balance
  await checkBalance(valueEth);

  // Check 3: Interactive confirmation
  const confirmed = await confirmAction(description, valueEth);
  if (!confirmed) {
    throw new CancellationError();
  }
}

// ── Contract write helper (sign + send + wait) ───────────────
// SAFETY: All writes go through preWriteGuard before execution.

export async function writeContract(
  address: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[],
  value?: bigint
): Promise<{ hash: string; blockNumber: bigint; gasUsed: bigint }> {
  const wallet = getWalletClient();
  const publicClient = getPublicClient();
  const account = getAccount();

  if (!wallet || !account) {
    throw new Error("No PRIVATE_KEY configured — cannot send transactions");
  }

  const spinner = startSpinner("Simulating transaction...");
  const { request } = await publicClient.simulateContract({
    address,
    abi,
    functionName,
    args,
    account,
    value,
  });
  succeedSpinner(spinner, "Simulation passed");

  const sendSpinner = startSpinner("Sending transaction...");
  const hash = await wallet.writeContract(request);
  succeedSpinner(sendSpinner, `TX sent: ${chalk.yellow(hash)}`);

  printInfo(`Explorer: ${chalk.underline(explorerTxUrl(hash))}`);

  const waitSpinner = startSpinner("Waiting for confirmation...");
  const receipt = await publicClient.waitForTransactionReceipt({
    hash,
    timeout: 60_000,
  });
  succeedSpinner(waitSpinner, `Confirmed in block ${chalk.cyan(String(receipt.blockNumber))}`);

  // Track spending
  if (value && value > 0n) {
    addSpent(value);
  }

  return {
    hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed,
  };
}

// ── Background ticker ────────────────────────────────────────

export async function printTicker(): Promise<void> {
  if (_quietMode || _jsonMode) return;
  const account = getAccount();
  if (!account) {
    console.log(chalk.gray("  ↻ Connect wallet to see live status"));
    return;
  }
  try {
    const client = getPublicClient();
    const identityAbi = loadAbi("CovenantIdentity");
    const escrowAbi = loadAbi("CovenantEscrow");

    const [totalAgents, totalTasks] = await Promise.all([
      client.readContract({ address: CONTRACTS.CovenantIdentity, abi: identityAbi, functionName: "totalAgents", args: [] }).catch(() => 0n),
      client.readContract({ address: CONTRACTS.CovenantEscrow, abi: escrowAbi, functionName: "taskCount", args: [] }).catch(() => 0n),
    ]);

    console.log(
      chalk.gray("  ↻ ") +
      chalk.white(`${Number(totalAgents)} agents`) +
      chalk.gray(" · ") +
      chalk.white(`${Number(totalTasks)} tasks`)
    );
  } catch {
    console.log(chalk.gray("  ↻ Protocol status unavailable"));
  }
}

// ── Error handler ─────────────────────────────────────────────

export function handleError(err: unknown): never {
  printFormattedError(err);
  process.exit(exitCodeFor(err));
}
