/**
 * corven_task — Task lifecycle via CovenantSDK
 */
import { z } from "zod";
import { runCommand, runForOutput } from "../lib/exec.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { parseEther, formatEther, isAddress, type Address, type Hex, keccak256, toBytes } from "viem";
import { getSDK, getPublicClient, loadAbi, CONTRACTS } from "../config.js";
import { formatTxResult, formatReadResult, formatError } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import { notSubmittedRefusal, TASK_STATUS } from "../lib/taskState.js";
import { writeWithRetry } from "../lib/retry-write.js";
import { requireTaskId } from "../lib/clientErrors.js";
import { notifyAgent } from "./corven-message.js";
import { recordDeliverable } from "../lib/deliverables.js";
import { hashBrief, readBriefCommitment } from "../lib/brief-binding.js";
import {
  KEY_SCHEME,
  SUBMISSION_TYPES,
  artifactHashOf,
  encodeAttestation,
  hashStruct,
  recordDeliverable as recordAttestation,
  requireCommitHash,
  structOf,
  submissionDomain,
} from "../lib/deliverable.js";
import type { TxResult } from "../types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const IPFS_GATEWAYS = [
  "https://gateway.pinata.cloud/ipfs",
  "https://ipfs.io/ipfs",
  "https://cloudflare-ipfs.com/ipfs",
];

function isCid(s: string): boolean {
  return /^Qm[1-9A-HJ-NP-Za-km-z]{44,}/.test(s) ||
    /^(bafy[a-zA-Z2-7]{52,})/.test(s) ||
    /^(b[ae][a-zA-Z2-7]{50,})/.test(s);
}

function isUrl(s: string): boolean {
  return /^https?:\/\//.test(s);
}

function extractCid(input: string): string | null {
  const httpMatch = input.match(/\/ipfs\/([a-zA-Z0-9]+)/);
  if (httpMatch) return httpMatch[1];
  if (isCid(input)) return input;
  return null;
}

async function fetchIpfsContent(input: string, timeoutMs = 10000): Promise<string | null> {
  try {
    let url: string;
    if (isUrl(input)) {
      url = input;
    } else {
      const cid = extractCid(input);
      if (!cid) return null;
      url = `${IPFS_GATEWAYS[0]}/${cid}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const resp = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return null;
    const contentType = resp.headers.get("content-type") || "";
    if (contentType.includes("json") || contentType.includes("text")) {
      return await resp.text();
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    return buf.toString("base64");
  } catch {
    return null;
  }
}

async function waitAndFormat(hash: `0x${string}`): Promise<TxResult> {
  const client = getPublicClient();
  const receipt = await client.waitForTransactionReceipt({ hash });
  return { status: "success", txHash: hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
}

// TASK_STATUS (the escrow's status names, in declaration order) lives in
// lib/taskState.ts, together with the refusal that names the state a call found.

const schema = z.object({
  action: z.enum(["create", "fund", "submit", "verify", "dispute", "get", "list", "submit_milestone", "verify_milestone", "cancel", "claim", "refund", "verdict", "submit_verdict", "settle_dispute"]),
  taskId: z.number().optional(),
  worker: z.string().optional(),
  payment: z.string().optional(),
  deadline: z.union([z.number().int(), z.string().regex(/^\d+$/, "deadline must be unix seconds")]).optional()
    .describe("Unix timestamp in seconds (a number or a decimal string). No default: it is recorded on chain."),
  /**
   * The brief itself: the document the client is asking for, in full. Its bytes
   * are what the escrow commits to, so this is the value a verifier can later
   * compare against.
   */
  brief: z.string().optional(),
  /** A file whose bytes are the brief, for a document too long to inline. */
  briefPath: z.string().optional(),
  /**
   * Where the brief is published (an IPFS CID or a URL). Recorded beside the
   * commitment; when no `brief` or `briefPath` is given the tool fetches it and
   * hashes the bytes it received, never the pointer string.
   */
  descriptionHash: z.string().optional(),
  deliverableHash: z.string().optional(),
  /** The commit the worker delivered. The verdict covers this tree, not the tip. */
  commit: z.string().optional(),
  /** Tree id at commit:path. Computed from the repository when omitted. */
  tree: z.string().optional(),
  /** Subtree that was delivered, for a monorepo. */
  path: z.string().optional(),
  /** Public key that signed the commit. Defaults to ~/.covenant/commit-key.pub. */
  commitKey: z.string().optional(),
  // Verdict relay (action: submit_verdict). The signature is produced off-chain by
  // the escrow's verifier over the EIP-712 Verdict struct; the escrow only checks
  // that signature, so anyone may relay it.
  score: z.number().optional(),
  nonce: z.string().optional(),
  issuedAt: z.number().optional(),
  verifierSignature: z.string().optional(),
  // Dispute settlement (action: settle_dispute): the client's share in basis points.
  clientBps: z.number().optional(),
  /** Dispute filing (action: dispute): the bytes32 evidence hash the arbiter rules on. */
  evidenceHash: z.string().optional().describe("32-byte hex evidence hash for action 'dispute'; the arbiter's only input, so it is required rather than defaulted."),
  success: z.boolean().optional(),
  milestoneIndex: z.number().optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).optional().default("medium"),
  offset: z.number().optional().default(0).describe("Offset for list pagination (default 0)"),
  limit: z.number().optional().default(10).describe("Max tasks to return for list (default 10)"),
  status: z.enum(["created", "funded", "submitted", "completed", "failed", "disputed", "cancelled"]).optional().describe("Filter tasks by status (for list action)"),
  confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});


/**
 * The public key that signed the commit. Read from the worker's own file by
 * default: a submission that names a key nobody holds is refused by the verifier,
 * and a submission that names no key at all cannot prove authorship.
 */
function readCommitKey(explicitPath?: string): { keyMaterial: Hex; keyScheme: number } {
  const path = explicitPath ?? join(homedir(), ".covenant", "commit-key.pub");
  if (!existsSync(path)) {
    throw new Error(
      `no commit key at ${path}. A submission must name the public key that signed the commit: ` +
        `put it there, or pass commitKey: '<path to the .pub file>'.`
    );
  }
  const text = readFileSync(path, "utf-8").trim();
  if (!text) throw new Error(`${path} is empty`);
  const keyMaterial = ("0x" + Buffer.from(text, "utf-8").toString("hex")) as Hex;
  const keyScheme = text.includes("BEGIN PGP") ? KEY_SCHEME.openpgp : KEY_SCHEME.ssh;
  return { keyMaterial, keyScheme };
}

/**
 * The tree id at commit:path. Fetched from the repository rather than taken on
 * trust: the attestation commits to it, and the verifier recomputes it before it
 * scores anything, so a wrong value would only cost the worker the job.
 */
async function computeTreeId(repoUrl: string, commit: string, path: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "covenant-tree-"));
  try {
    await runCommand("git", ["init", "--quiet", dir], { timeoutMs: 30000 });
    await runCommand("git", ["-C", dir, "fetch", "--quiet", "--depth", "1", repoUrl, commit], {
      timeoutMs: 60000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
    });
    const spec = path ? `${commit}:${path}` : `${commit}^{tree}`;
    const tree = await runForOutput("git", ["-C", dir, "rev-parse", spec], { timeoutMs: 15000 });
    if (!tree) throw new Error(`git could not resolve ${spec} in ${repoUrl}`);
    return tree;
  } catch (e) {
    throw new Error(
      `could not read the tree at ${commit}${path ? `:${path}` : ""} from ${repoUrl}: ` +
        `${e instanceof Error ? e.message : String(e)}. Pass tree: '<tree id>' if you already have the repository.`
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What to tell the caller after a two-transaction dispute.
 *
 * Two transactions cannot be atomic, so the only honest report is one that names
 * exactly how far it got. The dangerous state is the half-done one - escrow
 * frozen, arbiter unaware - and it must never read as success: the user would
 * believe they had disputed and the money would sit frozen with no ruling coming.
 */
export function disputeOutcome(input: {
  taskId: string;
  freezeHash: string;
  fileHash: string | null;
  fileStatus: "success" | "failed" | "error" | "prepared" | null;
  fileError: string | null;
  disputeId: number | null;
}) {
  const { taskId, freezeHash, fileHash, fileStatus, fileError, disputeId } = input;
  if (fileHash && fileStatus === "success" && disputeId !== null) {
    return {
      filed: true,
      title: `Dispute filed on task #${taskId}`,
      reason: "",
      next: "",
      result: {
        taskId,
        disputeId: String(disputeId),
        evidenceHash: "recorded on the arbitration contract",
        freezeTx: freezeHash,
        fileTx: fileHash,
        state: "The task is Disputed and the arbiter has the dispute. Each side may stake 0.001 ETH or more with corven_arbitration action 'stake'; a clear loss forfeits half the stake. Settlement needs a ruling, then corven_arbitration action 'settle'.",
      },
    };
  }
  return {
    filed: false,
    title: `Task #${taskId} is FROZEN but the dispute was NOT filed`,
    reason:
      `The escrow transaction succeeded (${freezeHash}), so the task is Disputed and release is frozen. ` +
      `CovenantArbitration.createDispute did not succeed${fileError ? `: ${fileError}` : fileStatus ? ` (status ${fileStatus})` : ""}. ` +
      "No dispute id exists, so no arbiter has this dispute and no ruling can come. " +
      "The only exits from here are the escrow owner settling the task, or a 14-day void that leaves the escrow locked.",
    next:
      "Retry only the filing half. CovenantArbitration refuses a second dispute for the same task (DisputeAlreadyFiled) and names the one that exists, so the retry cannot double-file: " +
      `corven_arbitration({ action: 'create', taskId: ${taskId}, evidenceHash: '<the same 0x... hash>', confirm: true }). ` +
      "Do not run corven_task dispute again: the freeze already happened.",
    result: null,
  };
}

/**
 * What to tell a client whose task has a verdict that cannot release.
 *
 * The escrow refuses it with NoPassingVerdict, which is accurate and useless: the
 * worker is waiting to be paid and the client needs to know what to do next. The
 * pass line is 80, so a verdict recorded below it - including one recorded when the
 * escrow's bar was still 70 - releases nothing, and the way out is a fresh verdict
 * from the verifier, which replaces the record because a below-line verdict is
 * never treated as final.
 */
export function belowPassLineMessage(taskId: string, verdict: { score: number; threshold: number }): string {
  return (
    `Task #${taskId} has a verdict of ${verdict.score}/100, which is below the pass line of 80, so the escrow will not release payment. ` +
    (verdict.threshold < 80
      ? `It was recorded when the escrow's bar was ${verdict.threshold}, and that bar no longer decides anything: the pass line is absolute, so an old 75 does not become a pass. `
      : "") +
    "The way out is a fresh verdict from the verifier at 80 or above: re-score the deliverable (corven_verify), and the new verdict replaces this one on chain. " +
    "If this task is already in Submitted, the running auto-verifier now finds it on its own and re-scores it; no one has to resubmit. " +
    "A fresh passing verdict still needs the client's signature to move the money: completeTask carries it, and the auto-verifier signs it only when its wallet is the task's client. " +
    "If the work genuinely does not clear the line, ask for a revision, or dispute the task and let the arbiter settle it."
  );
}

/**
 * The bytes the escrow will commit to, from whichever channel the caller has.
 *
 * Three ways in, one rule: what gets hashed is a document. `brief` is the text
 * itself, `briefPath` is a file on this machine, and `descriptionHash` is a
 * pointer that is fetched first - a CID or a URL is an address, not a brief, and
 * keccak of an address is a value no verifier can compare to anything. A fetch
 * that fails is a refusal here, because the alternative is a task whose
 * commitment is to a string nobody can produce a document for.
 */
async function resolveBriefBytes(args: {
  brief?: string;
  briefPath?: string;
  descriptionHash?: string;
}): Promise<{ bytes: Uint8Array; source: string } | { error: string; cause: string; fix: string }> {
  if (args.briefPath) {
    try {
      return { bytes: readFileSync(args.briefPath), source: `file ${args.briefPath}` };
    } catch (e) {
      return {
        error: `Could not read the brief at ${args.briefPath}.`,
        cause: e instanceof Error ? e.message : String(e),
        fix: "Pass a path this machine can read, or inline the brief with brief: '<document>'.",
      };
    }
  }
  if (args.brief) {
    return { bytes: Buffer.from(args.brief, "utf8"), source: "inline brief" };
  }
  const pointer = args.descriptionHash ?? "";
  if (!isCid(pointer) && !isUrl(pointer)) {
    return {
      error: "descriptionHash is not a CID or a URL.",
      cause: "A brief is either the document itself or a pointer to one; this string is neither.",
      fix: "Pass brief: '<the document>', briefPath: '/path/to/brief.json', or a real ipfs:// CID or https:// URL.",
    };
  }
  const fetched = await fetchIpfsContent(pointer);
  if (fetched === null) {
    return {
      error: `Could not fetch the brief at ${pointer}.`,
      cause:
        "The commitment is over the brief's bytes, and the bytes could not be read, so there is nothing to commit to. " +
        "Recording keccak of the pointer would put a value on chain that no verifier can compare to a document.",
      fix: "Publish the brief where this machine can read it, or pass it inline with brief: '<document>'.",
    };
  }
  return { bytes: Buffer.from(fetched, "utf8"), source: `fetched from ${pointer}` };
}

export function registerTaskTools(server: McpServer): void {
  server.registerTool(
    "corven_task",
    {
      title: "Task Manager",
      description:
        "Manage the full task lifecycle on COVENANT — create, fund, submit, verify, and dispute tasks.\n\n" +
        "ACTIONS:\n" +
        "  create — Post a new task. REQUIRES worker, payment, deadline and the brief (brief, briefPath, or a descriptionHash that can be fetched): there are no defaults, because a default would escrow money the caller never offered. Costs exactly the payment, locked in escrow. The escrow commits to keccak256 of the brief's bytes, and TaskBriefBound carries that commitment at submission.\n" +
        "  fund — Fund a created task's escrow. Requires payment, which must be at least the task's amount: the escrow takes exactly the task amount and refunds the rest to you in the same transaction.\n" +
        "  submit — Worker submits the deliverable (GitHub URL). REQUIRES deliverableHash: nothing is recorded that the caller did not supply. Gas only. One submission per task; a task past its deadline cannot be submitted.\n" +
        "  verify — Client releases the escrow to the worker. Needs a passing verdict on chain and the client's own signature; without a verdict the escrow reverts NoPassingVerdict.\n" +
        "  claim — Worker releases the escrow after the deadline has passed. Needs a passing verdict, the caller to be the worker, and status Submitted. Fails otherwise with NotWorker, NotSubmitted, DeadlineNotPassed or NoPassingVerdict.\n" +
        "  refund — Client reclaims the escrow when the worker missed the deadline without submitting. Needs the caller to be the client and a Funded task past its deadline. The worker loses reputation for the expiry.\n" +
        "  verdict — Read the verdict on record: score, the threshold it was judged against, the live threshold, its nonce, and whether it passes. Costs nothing.\n" +
        "  submit_verdict — Relay a verifier-signed verdict (score, nonce, issuedAt, verifierSignature). Gas only. The signature is the only authority, so any wallet may relay it; the nonce must exceed the stored one and issuedAt must be fresh, or the escrow reverts VerdictNonceUsed / VerdictNotFresh.\n" +
        "  settle_dispute — Escrow owner or the authorized arbitration contract closes a Disputed task, splitting the escrow by clientBps (0-10000). Pays both sides; the task ends as Settled. A party to the task can never call it.\n" +
        "  dispute — Freeze a task by moving it to Disputed. This is the escrow-side half only: it records the dispute on CovenantEscrow and stops any release, and it does NOT put the task in front of the arbiter. Nothing on the arbitration contract changes and no dispute id is created. To actually file, call corven_arbitration action 'create' with the same taskId and an evidenceHash (gas only, and each side may then stake 0.001 ETH or more); until you do, the only exits are the escrow owner settling it or a 14-day void that leaves the escrow locked.\n" +
        "  cancel — Cancel a task and refund escrowed funds to the client. Refused once a worker is assigned.\n" +
        "  get — Get task details by ID.\n" +
        "  list — List tasks, newest first, read from the chain (no local index). It walks back from the newest task id and\n" +
        "    stops after 200 ids, so a filtered list can come back short even when matching tasks exist further back.\n" +
        "  submit_milestone / verify_milestone — NOT AVAILABLE: V5 has no milestones. These two names are kept only so a\n" +
        "    caller that still asks for them is told why; they send nothing. Use submit and verify on a single task instead.\n\n" +
        "VERDICT GATE: CovenantEscrow will not release money for a task until a verifier-signed verdict whose score clears the escrow threshold is recorded for it. 'verify' and 'claim' both check this first and explain the gap instead of letting the call revert. Read the current state with action 'verdict'. The escrow requiring a verdict does not make the verifier's score a reason to pay: the verifier is experimental and is being hardened, and its verdict should not be the only thing gating a payment.\n\n" +
        "WORKFLOW: create -> fund -> submit -> (verdict recorded) -> verify (client) or claim (worker, after deadline)\n" +
        "STATUS VALUES: None, Created, Funded, Submitted, Disputed, Completed, Failed, Cancelled, Settled.\n" +
        "NO DEFAULT AMOUNTS: task.create will not invent a payment, a deadline, a description hash or a deliverable hash. Each is required and each is refused with the field name when missing, so nothing is spent or recorded that the caller did not give.\n" +
        "FEE: CovenantEscrow takes no cut. A completed task pays the worker the full escrowed amount, and there is no priority fee. Two other contracts in this system do charge, and they are not escrow fees: MultiTokenEscrow keeps 1% of the escrowed amount on a successful multi-token task (PROTOCOL_FEE_BPS 100), and TrainingMarketplace charges a platform fee on enrolment - 2.5% by default, set by its owner up to a maximum of 10%. Neither applies to a task created, funded and released through this tool.\n\n" +
        "WORKER SUBMISSION WORKFLOW:\n" +
        "1. Create a GitHub repo for your deliverable\n" +
        "2. Commit your code with tests and documentation\n" +
        "3. Push to GitHub\n" +
        "4. Submit the GitHub URL: corven_task({ action: 'submit', taskId: N, deliverableHash: 'https://github.com/...' })\n" +
        "5. The auto-verifier clones the repo, runs static analysis, and scores it. That verifier is experimental and is being hardened: its score is one input, and it should not be the only thing gating a payment. The escrow stores only keccak256(deliverableHash); this server also records the URL it hashed, keyed by that hash, so the verifier can resolve the repository. A verifier running against this task from another machine cannot read that index: for a portable deliverable submit an IPFS CID, which the verifier fetches from a gateway instead.\n\n" +
        "WHEN TO USE: Any task that needs payment, delivery, and verification on-chain.\n\n" +
        "NEXT STEP: Wait for worker to submit, then call corven_task({ action: 'verify' })\n\n" +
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
        const sdk = getSDK();
        const { action } = args;

        if (action === "create") {
          // No default payment, deadline or description hash: each of those is
          // recorded on chain and the payment is escrowed, so inventing one
          // spends or records a value the caller never gave.
          const missing = (["worker", "payment", "deadline"] as const).filter(
            (field) => args[field] === undefined || args[field] === ""
          );
          if (missing.length > 0) {
            return formatStructuredError(
              `create needs ${missing.join(", ")}.`,
              "task.create does not default the payment or the deadline: a default here would escrow money and record terms the caller never set.",
              `Call corven_task({ action: 'create', worker: '0x...', payment: '0.01', deadline: <unix seconds>, brief: '<the brief document>', confirm: true }). Missing now: ${missing.join(", ")}.`,
              false
            );
          }
          if (!args.brief && !args.briefPath && !args.descriptionHash) {
            return formatStructuredError(
              "create needs the brief.",
              "The escrow stores one bytes32, and it is the commitment the work is judged against. Hashing nothing, or hashing a pointer string, leaves a verifier with a value it cannot compare to any document.",
              "Pass brief: '<the brief document>', or briefPath: '/path/to/brief.json', or descriptionHash: '<ipfs cid or url>' to have the tool fetch and hash the published copy.",
              false
            );
          }
          if (!isAddress(args.worker!)) {
            return formatStructuredError(
              "Invalid worker address.",
              "worker must be a 42-character 0x address; the escrow records it as the only address that can be paid.",
              "Pass the worker's full address, for example 0x70997970C51812dc3A010C7d01b50e0d17dc79C8.",
              false
            );
          }
          const paymentNum = Number(args.payment);
          if (!Number.isFinite(paymentNum) || paymentNum <= 0 || paymentNum > 100) {
            return formatStructuredError(
              "Invalid payment amount.",
              "payment must be a decimal ETH string greater than 0 and at most 100.",
              "Pass payment as a decimal string such as \"0.01\".",
              false
            );
          }
          const deadline = Number(args.deadline);
          if (!Number.isInteger(deadline) || deadline <= Math.floor(Date.now() / 1000)) {
            return formatStructuredError(
              "Invalid deadline.",
              "deadline must be a unix timestamp in seconds in the future; the escrow refuses one that has passed or is more than a year out.",
              "Compute it from the current time, for example Date.now()/1000 + 86400.",
              false
            );
          }
          const paymentWei = parseEther(args.payment!);
          // What the escrow commits to is the brief's own bytes. A CID or a URL
          // is a pointer: keccak of the pointer is a value no verifier can ever
          // compare to a document, so a pointer is only ever used to fetch the
          // bytes it points at, and a fetch that fails refuses rather than
          // recording a commitment nothing can be checked against.
          const resolvedBrief = await resolveBriefBytes(args);
          if ("error" in resolvedBrief) {
            return formatStructuredError(
              resolvedBrief.error,
              resolvedBrief.cause,
              resolvedBrief.fix,
              false
            );
          }
          const briefBytes = resolvedBrief.bytes;
          const metaHash = hashBrief(briefBytes);
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Create task and fund escrow",
              cost: formatEther(paymentWei) + " ETH",
              briefHash: metaHash,
              briefBytes: briefBytes.length,
              briefSource: resolvedBrief.source,
              ...(args.descriptionHash ? { briefPointer: args.descriptionHash } : {}),
              reason:
                "Payment locked in TaskEscrow until worker completes. The escrow commits to briefHash, which is keccak256 of the brief's bytes: keep those bytes, because a verifier compares them to this value before it judges the work.",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await sdk.createTask(args.worker as Address, paymentWei, deadline, metaHash);
          const result = await waitAndFormat(hash);
          if (result.status === "success") {
            notifyAgent(args.worker!, "task_created", `New task assigned to you: ${formatEther(paymentWei)} ETH`, 0);
          }
          return formatTxResult(result);
        }

        if (action === "fund") {
          if (!args.payment) {
            return formatStructuredError(
              "fund needs payment.",
              "The escrow takes the task's own amount and refunds anything above it, so the payment you send has to be at least that amount. There is no default.",
              "Call corven_task({ action: 'fund', taskId: N, payment: '0.01', confirm: true }).",
              false
            );
          }
          const paymentWei = parseEther(args.payment);
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Fund task #" + args.taskId + " escrow",
              cost: formatEther(paymentWei) + " ETH",
              reason: "ETH added to task escrow for worker payment",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await sdk.fundTask(requireTaskId(args.taskId), paymentWei);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "submit") {
          if (!args.deliverableHash) {
            return formatStructuredError(
              "submit needs deliverableHash.",
              "The deliverable hash is the on-chain record of what was delivered. The tool used to write keccak256(\"QmDelivered\") when none was given, which recorded a deliverable nobody produced.",
              "Pass the GitHub URL or IPFS CID of the work, for example corven_task({ action: 'submit', taskId: N, deliverableHash: 'https://github.com/you/repo', confirm: true }).",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Submit deliverable for task #" + args.taskId,
              cost: "0 ETH (gas only)",
              reason: "No direct cost, but commits your submission. Submission guide: The deliverableHash should be a GitHub HTTPS URL (https://github.com/user/repo) so the auto-verifier can clone, test, and score it. IPFS CIDs cannot be auto-verified.",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          // The on-chain value is the hash of an attestation, not of a bare URL:
          // the attestation carries the repo and the commit, so the verifier can
          // resolve exactly what was submitted and check its own hash of the tree
          // against what the escrow holds. The submission index is recorded under
          // that same bytes32, so both records point at one submission.
          const taskIdBig = requireTaskId(args.taskId);
          const repoUrl = args.deliverableHash || "";
          if (!repoUrl) {
            return formatStructuredError(
              "submit needs deliverableHash (the repository URL).",
              "The attestation names the repository, so there is nothing to submit without one.",
              "Pass deliverableHash: 'https://github.com/you/repo' together with commit: '<40 hex>'.",
              false
            );
          }
          if (!args.commit) {
            return formatStructuredError(
              "submit needs commit.",
              "A verdict covers one tree, and the tree is reached through a commit. Without one the verifier would score whatever the branch held at the time.",
              "Pass commit: '<40 hex>' for the commit you are delivering.",
              false
            );
          }
          // Refused here, before the tree is resolved, before the attestation is
          // built and before anything is signed: a commit that is not a commit
          // used to be zeroed inside the struct, which sent a well-formed record
          // with no commit in it to the escrow and came back as an undecodable
          // revert instead of a typo in one argument.
          const commit = requireCommitHash(args.commit);
          const { getAccount, getWalletClient } = await import("../config.js");
          const account = getAccount();
          const wallet = getWalletClient();
          if (!account || !wallet) {
            return formatStructuredError(
              "A submission has to be signed by the worker.",
              "The attestation carries an EIP-712 signature by the worker's key, and no wallet is configured.",
              "Set PRIVATE_KEY in ~/.covenant/config.json.",
              false
            );
          }
          const publicClient = getPublicClient();
          const chainId = Number(await publicClient.getChainId());
          const path = args.path ?? "";
          const { keyMaterial, keyScheme } = readCommitKey(args.commitKey);
          const treeId = args.tree ?? (await computeTreeId(repoUrl, commit, path));
          const struct = structOf({
            taskId: taskIdBig,
            chainId,
            escrow: CONTRACTS.TaskEscrow as Address,
            worker: account.address,
            repoUrl,
            commit,
            path,
            artifactHash: artifactHashOf(treeId),
            keyMaterial,
            keyScheme,
            // structOf leaves issuedAt at 0 when it is not passed, and the escrow
            // refuses an attestation whose issuedAt is older than
            // ATTESTATION_MAX_AGE, so a zero here reverted AttestationNotFresh on
            // every submission. Both the hash and the worker's signature cover
            // this field, so it has to be set before either is produced.
            issuedAt: Math.floor(Date.now() / 1000),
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
          const attestation = encodeAttestation({ struct, repoUrl, path, keyMaterial, workerSignature });
          const deliverableHash = hashStruct(struct);
          const hash = await sdk.submitWork(taskIdBig, attestation);
          const result = await waitAndFormat(hash);
          if (result.status === "success") {
            const acct = (await import("../config.js")).getAccount();
            recordAttestation(Number(taskIdBig), attestation);
            // The escrow keeps the hash; the verifier needs the URL to clone it.
            // Record the pair under the exact bytes32 that went on chain, so
            // resolveRepoUrl can find the repository this submission names.
            recordDeliverable(deliverableHash, {
              url: args.deliverableHash!,
              taskId: Number(taskIdBig),
              worker: acct?.address ?? "",
              submittedAt: Math.floor(Date.now() / 1000),
            });
            if (acct) notifyAgent(acct.address, "task_submitted", `Deliverable submitted for task #${args.taskId}`, Number(args.taskId));
          }
          return formatTxResult(result);
        }

        if (action === "verify") {
          if (!args.confirm) {
            const taskInfo = await sdk.getTask(requireTaskId(args.taskId));
            return formatReadResult({
              confirmationRequired: true,
              action: "Approve and release payment for task #" + args.taskId,
              worker: taskInfo.worker,
              payment: formatEther(taskInfo.payment) + " ETH",
              reason: "Releases escrowed ETH to worker. Requires a passing verifier verdict on chain; a client signature is generated automatically.",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }

          const walletClient = (await import("../config.js")).getWalletClient();
          const account = (await import("../config.js")).getAccount();
          if (!walletClient || !account) return formatError(new Error("Wallet required. Set PRIVATE_KEY in ~/.covenant/config.json"));

          const publicClient = getPublicClient();
          const chainId = Number(await publicClient.getChainId());
          const escrowAddr = CONTRACTS.TaskEscrow as Address;
          const taskIdBig = requireTaskId(args.taskId);

          // Contract expects: keccak256(abi.encodePacked(taskId, chainid, address(this)))
          const taskData = await sdk.getTask(taskIdBig);
          // completeTask reverts NotSubmitted for anything but a Submitted task, so
          // a release on a completed or funded task is refused with the state it is
          // actually in rather than with the escrow's bare revert.
          const stateRefusal = notSubmittedRefusal(taskData.status, { taskId: taskIdBig, action: "verify" });
          if (stateRefusal) {
            return formatStructuredError(stateRefusal.error, stateRefusal.cause, stateRefusal.fix, stateRefusal.retryable);
          }
          if (taskData.client.toLowerCase() !== account.address.toLowerCase()) {
            return formatError(new Error(`Only the task client (${taskData.client}) can verify. You are ${account.address}.`));
          }

          // The escrow only releases on a verifier verdict that clears its threshold.
          // Check it here so the client gets a clear reason instead of a bare revert.
          const passing = await sdk.hasPassingVerdict(taskIdBig);
          if (!passing) {
            const verdict = await sdk.getVerdict(taskIdBig);
            return formatError(
              new Error(
                verdict.nonce === 0n
                  ? `Task #${args.taskId} has no verifier verdict on chain yet, so the escrow will not release payment. The verifier must attest first (corven_verify deep, then the verifier submits the verdict).`
                  : belowPassLineMessage(String(args.taskId), verdict)
              )
            );
          }

          const pad32 = (val: bigint | number | string) => {
            const hex = BigInt(val).toString(16).padStart(64, "0");
            return hex;
          };
          const rawMessage = `0x${pad32(taskIdBig)}${pad32(chainId)}${escrowAddr.toLowerCase().slice(2)}`;
          const messageHash = keccak256(rawMessage as `0x${string}`);
          // The account object, not its address: a bare address makes viem fall
          // back to the node's personal_sign, which the public Base Sepolia
          // endpoints do not serve (MethodNotFound), so release failed there
          // every time. The object signs locally.
          const signature = await walletClient.signMessage({
            account,
            message: { raw: messageHash },
          });

          const hash = await walletClient.writeContract({
            address: escrowAddr,
            // completeTask exists on CovenantEscrow only; the legacy TaskEscrow ABI
            // has no such function, so encoding against it threw before any call.
            abi: loadAbi("CovenantEscrow"),
            functionName: "completeTask",
            args: [taskIdBig, signature],
            chain: (await import("../config.js")).CHAIN,
            account,
          });
          const result = await waitAndFormat(hash);
          if (result.status === "success") {
            notifyAgent(taskData.worker, "task_completed", `Task #${args.taskId} verified and payment released`, Number(args.taskId));
          }
          return formatTxResult(result);
        }

        if (action === "dispute") {
          // Disputing is two on-chain steps, and a user who says "dispute" means
          // both: the escrow freezes the money, and the arbiter gets a dispute it
          // can rule on. Doing only the first used to leave a Disputed task the
          // arbiter had never heard of, with no exit but the owner settling it.
          const taskIdBig = requireTaskId(args.taskId);
          const evidence = (args.evidenceHash ?? "").trim();
          if (!evidence) {
            return formatStructuredError(
              "dispute needs evidenceHash.",
              "A dispute is only worth filing if the arbiter has something to rule on: CovenantArbitration.createDispute stores a bytes32 evidence hash and nothing else. This tool will not invent one.",
              "Hash your evidence bundle (or an IPFS CID) to 32 bytes and pass it: corven_task({ action: 'dispute', taskId: N, evidenceHash: '0x...', confirm: true }).",
              false
            );
          }
          if (!/^0x[0-9a-fA-F]{64}$/.test(evidence)) {
            return formatStructuredError(
              "evidenceHash must be a 32-byte hex value.",
              `Got ${evidence}, which is not 0x followed by 64 hex characters.`,
              "Pass the bytes32 hash, not the raw text and not a bare CID.",
              false
            );
          }
          const arbitrationAddress = (CONTRACTS as unknown as Record<string, Address>).CovenantArbitration;
          if (!arbitrationAddress) {
            return formatStructuredError(
              "No arbitration contract is configured.",
              "Filing a dispute needs CovenantArbitration. Without it the escrow can be frozen but the arbiter cannot be told, and this tool will not do half the job.",
              "Set the arbitration address in ~/.covenant/config.json (or COVENANT_ARBITRATION_ADDRESS) and retry.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "File a dispute on task #" + args.taskId,
              cost: "0 ETH (gas only), two transactions: CovenantEscrow.disputeTask, then CovenantArbitration.createDispute.",
              reason: "The first freezes the escrow and stops any release. The second puts the dispute in front of the arbiter and is what makes it resolvable. Each side may then stake 0.001 ETH or more, and a clear loss forfeits half of that stake.",
              evidenceHash: evidence,
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const freezeHash = await sdk.disputeTask(taskIdBig);
          const freeze = await waitAndFormat(freezeHash);
          if (freeze.status !== "success") {
            // The first transaction is the only one that ran, so nothing is frozen.
            return formatTxResult(freeze);
          }
          let fileHash: `0x${string}` | null = null;
          let fileError: string | null = null;
          try {
            const walletClient = (await import("../config.js")).getWalletClient();
            if (!walletClient) throw new Error("Wallet required for dispute filing");
            fileHash = await walletClient.writeContract({
              address: arbitrationAddress,
              abi: loadAbi("CovenantArbitration"),
              functionName: "createDispute",
              args: [taskIdBig, evidence as `0x${string}`],
              chain: (await import("../config.js")).CHAIN,
              account: (await import("../config.js")).getAccount(),
            });
          } catch (e) {
            fileError = e instanceof Error ? e.message : String(e);
          }
          const filed = fileHash ? await waitAndFormat(fileHash) : null;
          const disputeId = filed && filed.status === "success"
            ? Number(await getPublicClient().readContract({
                address: arbitrationAddress,
                abi: loadAbi("CovenantArbitration"),
                functionName: "disputeCount",
                args: [],
              }))
            : null;
          const outcome = disputeOutcome({
            taskId: String(taskIdBig),
            freezeHash,
            fileHash,
            fileStatus: filed?.status ?? null,
            fileError,
            disputeId,
          });
          if (!outcome.filed) {
            return formatStructuredError(outcome.title, outcome.reason, outcome.next, false);
          }
          return formatReadResult(outcome.result, outcome.title);
        }

        if (action === "submit_milestone" || action === "verify_milestone") {
          // V5 CovenantEscrow has no milestone surface: no submitMilestone, no
          // verifyMilestone, no milestone data. These actions used to send those
          // V1 calls at the V5 escrow address, so every one of them reverted.
          // They are kept only to answer a caller that still asks by name.
          return formatStructuredError(
            `${action} is not available: V5 has no milestones.`,
            "CovenantEscrow has no submitMilestone or verifyMilestone and stores no milestone data, so there is nothing on chain for this action to call. It used to encode the V1 function against the V5 escrow, which reverted every time.",
            "Use one task with one deliverable: corven_task({ action: 'submit' }) then corven_task({ action: 'verify' }). For staged payments, create separate tasks.",
            false
          );
        }

        if (action === "cancel") {
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Cancel task #" + args.taskId,
              cost: "0 ETH (gas only)",
              reason: "Cancels the task and refunds escrowed funds to the client",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await sdk.cancelTask(requireTaskId(args.taskId));
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "claim") {
          // Worker's fallback when the client goes quiet after a passing verdict.
          const taskIdBig = requireTaskId(args.taskId);
          const taskData = await sdk.getTask(taskIdBig);
          // The status is read before anything else because it decides whether the
          // call can succeed at all. claimVerifiedTask reverts NotSubmitted for
          // every status except Submitted, and answering that revert with "no
          // submission yet, have the worker submit" is wrong for all of them but
          // Funded: a completed task was told to submit work it had already been
          // paid for. This refusal names the state and the action it allows.
          const stateRefusal = notSubmittedRefusal(taskData.status, { taskId: taskIdBig, action: "claim" });
          if (stateRefusal) {
            return formatStructuredError(stateRefusal.error, stateRefusal.cause, stateRefusal.fix, stateRefusal.retryable);
          }
          const acct = (await import("../config.js")).getAccount();
          if (!acct) return formatError(new Error("Wallet required. Set PRIVATE_KEY in ~/.covenant/config.json"));
          if (String(taskData.worker).toLowerCase() !== acct.address.toLowerCase()) {
            return formatStructuredError(
              `Only the task worker (${taskData.worker}) can claim this task.`,
              "CovenantEscrow.claimVerifiedTask reverts NotWorker for anyone else.",
              "Connect the worker wallet, or have the client release with action 'verify'.",
              false
            );
          }
          const passing = await sdk.hasPassingVerdict(taskIdBig);
          if (!passing) {
            const verdict = await sdk.getVerdict(taskIdBig);
            return formatStructuredError(
              verdict.nonce === 0n
                ? `Task #${args.taskId} has no verdict on chain, so the escrow will not pay out.`
                : belowPassLineMessage(String(args.taskId), verdict),
              "claimVerifiedTask requires a passing verdict (escrow error NoPassingVerdict).",
              "Get a verdict recorded first (action 'submit_verdict'), or ask the client to release.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Claim escrow for task #" + args.taskId,
              amount: formatEther(taskData.payment) + " ETH",
              reason: "Pays the full escrowed amount to the worker. Allowed only after the deadline has passed and with a passing verdict on chain.",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await sdk.claimVerifiedTask(taskIdBig);
          const result = await waitAndFormat(hash);
          if (result.status === "success") {
            notifyAgent(String(taskData.client), "task_claimed", `Worker claimed task #${args.taskId} after the deadline on a passing verdict`, Number(args.taskId));
          }
          return formatTxResult(result);
        }

        if (action === "refund") {
          // Client's exit when an assigned worker never submits and the deadline passes.
          const taskIdBig = requireTaskId(args.taskId);
          const taskData = await sdk.getTask(taskIdBig);
          const acct = (await import("../config.js")).getAccount();
          if (!acct) return formatError(new Error("Wallet required. Set PRIVATE_KEY in ~/.covenant/config.json"));
          if (String(taskData.client).toLowerCase() !== acct.address.toLowerCase()) {
            return formatStructuredError(
              `Only the task client (${taskData.client}) can reclaim this escrow.`,
              "CovenantEscrow.refundExpiredTask reverts NotClient for anyone else.",
              "Connect the client wallet. A worker who did submit should use action 'claim' instead.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Reclaim escrow for task #" + args.taskId,
              amount: formatEther(taskData.payment) + " ETH",
              reason: "Returns the escrow to the client. Requires a funded task whose deadline has passed with no submission. The assigned worker loses reputation for the expiry.",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await sdk.refundExpiredTask(taskIdBig);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "verdict") {
          // Read path: the record, whether it passes, its nonce, and the live bar.
          const taskIdBig = requireTaskId(args.taskId);
          const [verdict, passing, liveThreshold] = await Promise.all([
            sdk.getVerdict(taskIdBig),
            sdk.hasPassingVerdict(taskIdBig),
            sdk.verificationThreshold(),
          ]);
          // The signer and the live verifier are read straight from the escrow, not
          // through the SDK's decoded struct: a verdict signed by a verifier that
          // has since been rotated out is the thing an operator most needs to see,
          // and the escrow is the only place that answer is authoritative. A record
          // written before VerdictRecord carried a signer reads back null, which is
          // not the same as the zero address: it means the record predates the field
          // and cannot release money.
          // Everything below is read tolerantly. The escrow's ABI grew fields
          // (the signer word, verifierEpoch, PASS_SCORE) and the implementation
          // behind the proxy may be older than this server: a six-field decode of a
          // five-field return throws "Position 191 is out of bounds", and one
          // missing selector must not cost the caller the whole answer. Each field
          // that cannot be read is reported as unavailable, and the one that decides
          // money - hasPassingVerdict - is asked directly rather than recomputed.
          const escrowAbi = loadAbi("CovenantEscrow");
          const publicClient = getPublicClient();
          const readOrNull = async <T,>(fn: string, callArgs: unknown[] = []): Promise<T | null> => {
            try {
              return (await publicClient.readContract({
                address: CONTRACTS.TaskEscrow,
                abi: escrowAbi,
                functionName: fn,
                args: callArgs,
              })) as T;
            } catch {
              return null;
            }
          };
          const [rawVerdict, liveVerifier, liveEpoch, recordEpoch, passScore] = await Promise.all([
            readOrNull<any>("getVerdict", [taskIdBig]),
            readOrNull<string>("verifier"),
            readOrNull<bigint>("verifierEpoch"),
            readOrNull<bigint>("verdictEpoch", [taskIdBig]),
            readOrNull<bigint>("PASS_SCORE"),
          ]);
          // The signer is the sixth word when the implementation records one. An
          // older implementation returns five, so a missing word is "not recorded",
          // not the zero address.
          const rawSigner = Array.isArray(rawVerdict) ? rawVerdict[5] : rawVerdict?.signer;
          const signer =
            rawSigner === undefined || rawSigner === null || /^0x0{40}$/i.test(String(rawSigner))
              ? null
              : String(rawSigner);
          const unavailable = "unavailable on this escrow implementation";
          return formatReadResult({
            taskId: String(taskIdBig),
            hasVerdict: verdict.nonce !== 0n,
            score: verdict.score,
            thresholdWhenAccepted: verdict.threshold,
            thresholdNow: liveThreshold,
            passScore: passScore === null ? unavailable : String(passScore),
            passes: passing,
            nonce: verdict.nonce.toString(),
            issuedAt: verdict.issuedAt.toString(),
            deliverableHash: verdict.deliverableHash,
            signer: signer ?? "none recorded",
            verifierNow: liveVerifier ?? unavailable,
            signerIsVerifier: signer && liveVerifier ? signer.toLowerCase() === liveVerifier.toLowerCase() : unavailable,
            epochWhenAccepted: recordEpoch === null ? unavailable : recordEpoch.toString(),
            epochNow: liveEpoch === null ? unavailable : liveEpoch.toString(),
            next: passing
              ? "This verdict releases the escrow: the client can approve with action 'verify', or the worker can 'claim' after the deadline."
              : signer
                ? "This verdict releases nothing. Re-score the deliverable so the verifier records a fresh verdict at or above the pass line; a below-line verdict is never final."
                : "This verdict predates the field that records its signer, so it cannot be audited and it releases nothing. Submit a fresh verdict.",
            note: signer
              ? "signer is the address that signed this verdict; verifierNow is the address whose verdicts the escrow honours now. When they differ, or when the epochs differ, this verdict releases nothing: the verifier was rotated after it was recorded and a fresh verdict from verifierNow is required. thresholdWhenAccepted is the bar it was judged against; the pass line itself is passScore, and a score below it never releases however old the bar was."
              : "signer is 'none recorded': this verdict predates the field that records its signer, so it cannot be audited and it releases nothing. Submit a fresh verdict.",
          }, `Verdict for task #${taskIdBig}`);
        }

        if (action === "submit_verdict") {
          // Permissionless relay of a verifier-signed verdict. The caller does not
          // need to be the verifier; the EIP-712 signature is the authority.
          const taskIdBig = requireTaskId(args.taskId);
          if (args.score === undefined || !args.nonce || args.issuedAt === undefined || !args.verifierSignature) {
            return formatStructuredError(
              "submit_verdict needs score, nonce, issuedAt and verifierSignature.",
              "The escrow recovers the signer from the signature and rejects it unless it is the configured verifier.",
              "Have the verifier sign the Verdict struct (taskId, worker, deliverableHash, score, nonce, issuedAt), then pass all five fields.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Record verdict for task #" + args.taskId,
              cost: "0 ETH (gas only)",
              reason: "A verdict at or above the escrow threshold unlocks release. A nonce that is not greater than the stored one reverts VerdictNonceUsed, and a stale or future issuedAt reverts VerdictNotFresh.",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const score = args.score;
          const nonce = args.nonce;
          const issuedAt = args.issuedAt;
          const verifierSignature = args.verifierSignature;
          // A signed verdict is worth resending. A transport failure means it never
          // reached the chain: the nonce is only consumed when it does, and issuedAt
          // stays fresh long enough for a retry. A revert is the chain answering, so
          // the loop stops on the first one and the reason is reported. Without this
          // a single 429 on the public endpoint dropped a verdict the caller still
          // held, leaving the task Submitted with its money in escrow.
          const write = await writeWithRetry(
            () => sdk.submitVerdict(taskIdBig, score, BigInt(nonce), BigInt(issuedAt), verifierSignature as `0x${string}`),
            {
              attempts: 5,
              baseDelayMs: 1000,
              maxDelayMs: 8000,
              onAttempt: (n, kind, err) =>
                console.error(`[corven_task] submit_verdict attempt ${n} failed (${kind}): ${err instanceof Error ? err.message : err}`),
            }
          );
          if (!write.ok) {
            const parsed = parseContractError(write.error);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
          }
          return formatTxResult(await waitAndFormat(write.value));
        }

        if (action === "settle_dispute") {
          // Escrow owner or the authorized arbitration contract only.
          const taskIdBig = requireTaskId(args.taskId);
          const bps = args.clientBps;
          if (bps === undefined || bps < 0 || bps > 10000) {
            return formatStructuredError(
              "settle_dispute needs clientBps between 0 and 10000.",
              "The contract splits the escrow by basis points and reverts InvalidBps outside that range.",
              "10000 pays the client everything, 0 pays the worker everything.",
              false
            );
          }
          const taskData = await sdk.getTask(taskIdBig);
          if (Number(taskData.status) !== 4) {
            return formatStructuredError(
              `Task #${args.taskId} is not disputed (status ${TASK_STATUS[Number(taskData.status)] ?? taskData.status}).`,
              "settleDisputedTask reverts NotDisputed unless the task is in Disputed status.",
              "Dispute the task first with action 'dispute'.",
              false
            );
          }
          const amount = taskData.payment;
          const clientPayout = (amount * BigInt(bps)) / 10000n;
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Settle disputed task #" + args.taskId,
              clientBps: bps,
              clientPayoutEth: formatEther(clientPayout) + " ETH",
              workerPayoutEth: formatEther(amount - clientPayout) + " ETH",
              reason: "Closes the task as Settled and pays both sides. Only the escrow owner or the authorized arbitration contract can call it, and never a party to the task.",
              toProceed: "Call corven_task again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const hash = await sdk.settleDisputedTask(taskIdBig, bps);
          return formatTxResult(await waitAndFormat(hash));
        }

        if (action === "get") {
          const task = await sdk.getTask(requireTaskId(args.taskId));

          // getTask does not revert for an unknown id: it returns a zeroed
          // record, which used to be reported as a real task.
          if (!task.client || /^0x0+$/.test(String(task.client))) {
            return formatStructuredError(
              `No task with id ${args.taskId}.`,
              "CovenantEscrow.getTask returned an empty record for that id.",
              "Use corven_task({ action: 'list' }) or create the task first.",
              false
            );
          }

          const result: Record<string, any> = {
            taskId: String(task.taskId ?? requireTaskId(args.taskId)),
            client: task.client,
            worker: task.worker,
            paymentEth: formatEther(task.payment),
            status: TASK_STATUS[Number(task.status)] || "Unknown",
          };

          // The brief's commitment, read from the chain. `getTask` has no
          // description field (the v5 ABI has no such member, and the SDK fills
          // one with an empty string), so this tool used to advertise a brief it
          // could never resolve. The commitment is real: TaskBriefBound in the
          // submission block, or TaskCreated for a task created before that
          // event existed, and the answer says which.
          const commitment = await readBriefCommitment(getPublicClient() as never, {
            escrow: CONTRACTS.TaskEscrow as `0x${string}`,
            taskId: requireTaskId(args.taskId),
          });
          if (commitment.status === "found") {
            result.briefHash = commitment.commitment.hash;
            result.briefCommitmentFrom =
              commitment.commitment.source === "task_brief_bound"
                ? `TaskBriefBound at block ${commitment.commitment.blockNumber}`
                : `TaskCreated at block ${commitment.commitment.blockNumber} (created before the brief-commitment event)`;
            result.briefNote =
              "This is keccak256 of the brief's bytes. Hand the brief to a verifier with this task: it hashes what it was given and refuses with brief_unbound unless the two match.";
          } else {
            result.briefHash = null;
            result.briefNote = commitment.detail;
          }

          // Resolve deliverableHash from IPFS
          const delHash = (task as any).deliverableHash || "";
          if (delHash && (isCid(delHash) || isUrl(delHash))) {
            const resolved = await fetchIpfsContent(delHash);
            if (resolved) {
              result.deliverableHash = delHash;
              result.deliverable = resolved;
            }
          }

          return formatReadResult(result, `Task #${args.taskId}`);
        }

        if (action === "list") {
          const count = Number(await sdk.getTaskCount());
          if (count === 0) {
            return formatReadResult({ totalTasks: 0, tasks: [] }, "Task List");
          }
          const offset = args.offset || 0;
          const limit = Math.min(args.limit || 10, 50);
          const filterWorker = args.worker ? args.worker.toLowerCase() : null;
          const filterStatus = args.status ? args.status.toLowerCase() : null;
          const tasks: any[] = [];
          // Ids start at 1: taskCount is the last id handed out. Starting the
          // walk at 0 added a phantom "Task ID: 0, Status: None" row.
          const start = Math.max(1, count - offset);
          const end = Math.max(1, start - limit - 200);
          for (let i = start; i >= end && tasks.length < limit; i--) {
            try {
              const task = await sdk.getTask(BigInt(i));
              const statusName = TASK_STATUS[Number(task.status)] || "Unknown";
              if (filterWorker && task.worker.toLowerCase() !== filterWorker) continue;
              if (filterStatus && statusName.toLowerCase() !== filterStatus) continue;
              tasks.push({
                taskId: i,
                client: task.client,
                worker: task.worker,
                paymentEth: formatEther(task.payment),
                status: statusName,
              });
            } catch { continue; }
          }
          return formatReadResult({
            totalTasks: count,
            filtered: filterWorker || filterStatus ? true : false,
            returned: tasks.length,
            scanned: Math.max(0, start - end),
            note: "Read from the chain, not from a local index. The scan is bounded to the most recent 200 task ids, so a short or empty filtered list does not mean no matching task exists.",
            tasks,
          }, "Task List");
        }

        return formatReadResult({ error: "Unknown action" }, "Error");
      } catch (e) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
