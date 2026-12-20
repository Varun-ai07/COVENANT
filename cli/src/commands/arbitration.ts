/**
 * covenant arbitration — CovenantArbitration subcommands.
 *
 *   create      — create a dispute on a task
 *   stake       — stake on a dispute
 *   rule        — submit an arbiter ruling
 *   settle      — settle a dispute once its ruling window has passed
 *   post-bond   — post the bond the arbiter needs before it may rule
 *   withdraw-bond — take back the bond no outstanding dispute needs
 *   challenge   — challenge a ruling inside its window
 *   resolve-appeal — the owner decides a challenged ruling
 *   get         — get dispute details
 *   count       — get dispute count
 */
import { Command } from "commander";
import { formatEther, parseEther } from "viem";
import { loadAbi, CONTRACTS } from "../config.js";
import {
  readContract,
  writeContract,
  preWriteGuard,
  printHeader,
  printField,
  printSuccess,
  shortAddr,
  handleError,
} from "../utils.js";

const ABI = loadAbi("CovenantArbitration");

// ──────────────────────────────────────────────────────────────
// create
// ──────────────────────────────────────────────────────────────

async function createDispute(taskId: string, evidenceHash: string): Promise<void> {
  const id = parseInt(taskId, 10);
  if (isNaN(id) || id < 0) throw new Error("Task ID must be a non-negative integer");

  await preWriteGuard(
    `Create dispute for task #${id}.`,
    "0"
  );

  printHeader("Creating Dispute");
  printField("Task ID", String(id));
  printField("Evidence Hash", evidenceHash);

  const result = await writeContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "createDispute",
    [BigInt(id), evidenceHash as `0x${string}`]
  );

  printSuccess(`Dispute created — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// stake
// ──────────────────────────────────────────────────────────────

async function stakeDispute(disputeId: string): Promise<void> {
  const id = parseInt(disputeId, 10);
  if (isNaN(id) || id < 0) throw new Error("Dispute ID must be a non-negative integer");

  await preWriteGuard(
    `Stake on dispute #${id}.`,
    "0"
  );

  printHeader("Staking on Dispute");
  printField("Dispute ID", String(id));

  const result = await writeContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "stakeForDispute",
    [BigInt(id)]
  );

  printSuccess(`Staked on dispute — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// rule
// ──────────────────────────────────────────────────────────────

async function submitRuling(
  disputeId: string,
  ruling: string,
  splitBps: string,
  arbiterSig: string
): Promise<void> {
  const id = parseInt(disputeId, 10);
  if (isNaN(id) || id < 0) throw new Error("Dispute ID must be a non-negative integer");

  const rulingNum = parseInt(ruling, 10);
  if (isNaN(rulingNum) || rulingNum < 0 || rulingNum > 2) {
    throw new Error("Ruling must be 0 (reject), 1 (client), or 2 (worker)");
  }

  const split = parseInt(splitBps, 10);
  if (isNaN(split) || split < 0 || split > 10000) {
    throw new Error("Split must be 0-10000 basis points");
  }

  await preWriteGuard(
    `Submit ruling on dispute #${id}.`,
    "0"
  );

  printHeader("Submitting Ruling");
  printField("Dispute ID", String(id));
  printField("Ruling", ["Reject", "Client", "Worker"][rulingNum] ?? String(rulingNum));
  printField("Split", `${split / 100}%`);

  const result = await writeContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "submitRuling",
    [BigInt(id), rulingNum, split, arbiterSig as `0x${string}`]
  );

  printSuccess(`Ruling submitted — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// settle
// ──────────────────────────────────────────────────────────────

async function settleDispute(disputeId: string): Promise<void> {
  const id = parseInt(disputeId, 10);
  if (isNaN(id) || id < 0) throw new Error("Dispute ID must be a non-negative integer");

  await preWriteGuard(
    `Settle dispute #${id}. Funds will be distributed.`,
    "0"
  );

  printHeader("Settling Dispute");
  printField("Dispute ID", String(id));

  const result = await writeContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "settleDispute",
    [BigInt(id)]
  );

  printSuccess(`Dispute settled — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// post-bond
// ──────────────────────────────────────────────────────────────

async function postArbiterBond(amountEth: string): Promise<void> {
  const amount = parseFloat(amountEth);
  if (isNaN(amount) || amount <= 0) throw new Error("Bond amount must be a positive ETH value");

  await preWriteGuard(
    `Post ${amountEth} ETH to the arbiter bond. A ruling is refused until the free bond covers the dispute.`,
    amountEth
  );

  printHeader("Posting Arbiter Bond");
  printField("Amount", `${amountEth} ETH`);

  const result = await writeContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "postArbiterBond",
    [],
    parseEther(amountEth)
  );

  printSuccess(`Arbiter bond posted — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// withdraw-bond
// ──────────────────────────────────────────────────────────────

/** Disputes currently holding part of the bond, so a refusal can name them. */
async function openBondDisputes(disputeCount: bigint, limit = 200): Promise<string[]> {
  const total = Number(disputeCount);
  const first = Math.max(1, total - limit + 1);
  const open: string[] = [];
  for (let id = first; id <= total; id++) {
    const wei = (await readContract(
      CONTRACTS.CovenantArbitration,
      ABI,
      "arbiterBondByDispute",
      [BigInt(id)]
    )) as bigint;
    if (wei > 0n) open.push(`#${id} (${formatEther(wei)} ETH)`);
  }
  return open;
}

async function withdrawArbiterBond(amountEth: string): Promise<void> {
  const amount = parseFloat(amountEth);
  if (isNaN(amount) || amount <= 0) throw new Error("Withdrawal must be a positive ETH value");

  const [bond, committed, count] = (await Promise.all([
    readContract(CONTRACTS.CovenantArbitration, ABI, "arbiterBond", []),
    readContract(CONTRACTS.CovenantArbitration, ABI, "committedBonds", []),
    readContract(CONTRACTS.CovenantArbitration, ABI, "disputeCount", []),
  ])) as [bigint, bigint, bigint];

  const free = bond > committed ? bond - committed : 0n;
  const amountWei = parseEther(amountEth);
  if (amountWei > free) {
    const open = await openBondDisputes(count);
    throw new Error(
      `Only ${formatEther(free)} ETH of the ${formatEther(bond)} ETH bond is free to withdraw: ` +
        `${formatEther(committed)} ETH is committed to ruled-but-unsettled disputes` +
        (open.length ? ` ${open.join(", ")}` : "") +
        ". Settle those first, or withdraw less."
    );
  }

  await preWriteGuard(
    `Withdraw ${amountEth} ETH of the arbiter bond. ${formatEther(committed)} ETH stays committed to outstanding disputes.`,
    "0"
  );

  printHeader("Withdrawing Arbiter Bond");
  printField("Amount", `${amountEth} ETH`);
  printField("Committed", `${formatEther(committed)} ETH`);

  const result = await writeContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "withdrawArbiterBond",
    [amountWei]
  );

  printSuccess(`Arbiter bond withdrawn — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// challenge
// ──────────────────────────────────────────────────────────────

async function challengeRuling(disputeId: string, amountEth: string): Promise<void> {
  const id = parseInt(disputeId, 10);
  if (isNaN(id) || id < 0) throw new Error("Dispute ID must be a non-negative integer");
  const amount = parseFloat(amountEth);
  if (isNaN(amount) || amount <= 0) throw new Error("Challenge bond must be a positive ETH value");

  const needed = (await readContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "arbiterBondByDispute",
    [BigInt(id)]
  )) as bigint;
  if (parseEther(amountEth) < needed) {
    throw new Error(
      `Challenge bond must be at least ${formatEther(needed)} ETH, the bond this ruling tied up.`
    );
  }

  await preWriteGuard(
    `Challenge the ruling on dispute #${id} with a ${amountEth} ETH bond. Settlement is frozen until the owner resolves the appeal.`,
    amountEth
  );

  printHeader("Challenging Ruling");
  printField("Dispute ID", String(id));
  printField("Bond", `${amountEth} ETH`);

  const result = await writeContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "challengeRuling",
    [BigInt(id)],
    parseEther(amountEth)
  );

  printSuccess(`Ruling challenged — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// resolve-appeal
// ──────────────────────────────────────────────────────────────

async function resolveAppeal(disputeId: string, clientBps: string): Promise<void> {
  const id = parseInt(disputeId, 10);
  if (isNaN(id) || id < 0) throw new Error("Dispute ID must be a non-negative integer");
  const bps = parseInt(clientBps, 10);
  if (isNaN(bps) || bps < 0 || bps > 10000) {
    throw new Error("Client basis points must be 0-10000");
  }

  await preWriteGuard(
    `Resolve the appeal on dispute #${id} at ${bps / 100}% to the client. Owner only; a changed split pays the challenger out of the arbiter bond.`,
    "0"
  );

  printHeader("Resolving Appeal");
  printField("Dispute ID", String(id));
  printField("Client", `${bps / 100}%`);
  printField("Worker", `${(10000 - bps) / 100}%`);

  const result = await writeContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "resolveAppeal",
    [BigInt(id), bps]
  );

  printSuccess(`Appeal resolved — block ${result.blockNumber}`);
}

// ──────────────────────────────────────────────────────────────
// get
// ──────────────────────────────────────────────────────────────

async function getDispute(disputeId: string): Promise<void> {
  const id = parseInt(disputeId, 10);
  if (isNaN(id) || id < 0) throw new Error("Dispute ID must be a non-negative integer");

  const data = (await readContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "getDispute",
    [BigInt(id)]
  ));

  const isTuple = Array.isArray(data);

  printHeader(`Dispute #${id}`);

  if (isTuple) {
    printField("Task ID", String(data[0]));
    printField("Initiator", data[1] ? shortAddr(data[1]) : "—");
    printField("Evidence Hash", data[2] ?? "—");
    printField("Staked", String(data[3] ?? 0));
    printField("Ruling", String(data[4] ?? "—"));
    printField("Settled", data[5] ? "Yes" : "No");
  } else {
    printField("Task ID", String(data.taskId));
    printField("Initiator", data.initiator ? shortAddr(data.initiator) : "—");
    printField("Evidence Hash", data.evidenceHash ?? "—");
    printField("Staked", String(data.staked ?? 0));
    printField("Ruling", String(data.ruling ?? "—"));
    printField("Settled", data.settled ? "Yes" : "No");
  }
}

// ──────────────────────────────────────────────────────────────
// count
// ──────────────────────────────────────────────────────────────

async function disputeCount(): Promise<void> {
  const count = (await readContract(
    CONTRACTS.CovenantArbitration,
    ABI,
    "disputeCount",
    []
  )) as bigint;

  printHeader("Dispute Count");
  printField("Total", String(count));
}

// ──────────────────────────────────────────────────────────────
// Command registration
// ──────────────────────────────────────────────────────────────

export function registerArbitrationCommand(parent: Command): void {
  const arb = parent
    .command("arbitration")
    .description("Dispute arbitration operations (CovenantArbitration)");

  arb
    .command("create <taskId>")
    .description("Create a dispute on a task")
    .requiredOption("--evidence <hash>", "Evidence hash (bytes32)")
    .action(async (taskId, opts) => {
      try {
        await createDispute(taskId, opts.evidence);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("stake <disputeId>")
    .description("Stake on a dispute")
    .action(async (disputeId) => {
      try {
        await stakeDispute(disputeId);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("rule <disputeId>")
    .description("Submit an arbiter ruling (arbiter only)")
    .requiredOption("--ruling <0|1|2>", "0=reject, 1=client wins, 2=worker wins")
    .requiredOption("--split <bps>", "Split in basis points (0-10000)")
    .requiredOption("--sig <hash>", "Arbiter signature (bytes)")
    .action(async (disputeId, opts) => {
      try {
        await submitRuling(disputeId, opts.ruling, opts.split, opts.sig);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("settle <disputeId>")
    .description("Settle a ruled dispute")
    .action(async (disputeId) => {
      try {
        await settleDispute(disputeId);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("post-bond")
    .description("Post ETH to the arbiter bond (arbiter only)")
    .requiredOption("--amount <eth>", "ETH to bond")
    .action(async (opts) => {
      try {
        await postArbiterBond(opts.amount);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("withdraw-bond")
    .description("Withdraw bond no outstanding dispute needs (arbiter only)")
    .requiredOption("--amount <eth>", "ETH to withdraw from the free balance")
    .action(async (opts) => {
      try {
        await withdrawArbiterBond(opts.amount);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("challenge <disputeId>")
    .description("Challenge a ruling inside its window (client or worker only)")
    .requiredOption("--amount <eth>", "Challenge bond in ETH, at least the arbiter bond for this dispute")
    .action(async (disputeId, opts) => {
      try {
        await challengeRuling(disputeId, opts.amount);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("resolve-appeal <disputeId>")
    .description("Decide a challenged ruling (owner only)")
    .requiredOption("--client-bps <bps>", "Client's final share in basis points (0-10000)")
    .action(async (disputeId, opts) => {
      try {
        await resolveAppeal(disputeId, opts.clientBps);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("get <disputeId>")
    .description("Get dispute details")
    .action(async (disputeId) => {
      try {
        await getDispute(disputeId);
      } catch (e) {
        handleError(e);
      }
    });

  arb
    .command("count")
    .description("Get total dispute count")
    .action(async () => {
      try {
        await disputeCount();
      } catch (e) {
        handleError(e);
      }
    });
}
