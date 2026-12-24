/**
 * COVENANT Auto-Verifier
 *
 * Background service that automatically verifies worker deliverables.
 * Polls CovenantEscrow for TaskSubmitted events, runs verification pipeline,
 * and auto-approves/rejects based on score.
 *
 * Security:
 * - URL validation (GitHub/GitLab/Bitbucket HTTPS only)
 * - Rate limiting (max 5 concurrent verifications)
 * - Timeout on all operations (60s clone, 120s analysis)
 * - Cleanup of temp dirs after verification
 * - No eval(), no user-controlled code execution
 * - Input validation on all contract reads
 * - Graceful shutdown with cleanup
 */
import {
  createPublicClient,
  createWalletClient,
  decodeAbiParameters,
  http,
  type Address,
  type Chain,
  type Hash,
  keccak256,
  toBytes,
} from "viem";
import { failoverTransport, rpcUrls, describeRpcServing } from "./lib/rpc-failover.js";
import { privateKeyToAccount } from "viem/accounts";
import { execFileSync, spawn } from "child_process";
import { existsSync, mkdirSync, rmSync } from "fs";
import { runCommand, runForOutput } from "./lib/exec.js";
import { CHAIN, CONTRACTS, getConnectedChain } from "./config.js";
import { lookupDeliverable } from "./lib/deliverables.js";
import { readVerdictRecord } from "./lib/verdict-record.js";
import { loadStore, saveStore } from "./lib/store.js";
import { writeWithRetry, readWithRetry } from "./lib/retry-write.js";
import { SignerQueue, sendSerialised } from "./lib/write-queue.js";
import { notifyAgent } from "./tools/corven-message.js";
import { assertSafeRepoUrl, committedPathsAt, scoreRepository } from "./lib/verify.js";
import { bindBrief, readBriefCommitment, readBriefFromTree, describeCommitment } from "./lib/brief-binding.js";
import {
  attestationFromEvent,
  hashStruct,
  verifyAttestation,
  type Attestation,
  type SubmissionStruct,
} from "./lib/deliverable.js";
import { assertWorkerRegistered } from "./lib/worker-registration.js";
import {
  assertWorkerOutsideKeySet,
  declarationChanged,
  describeVerifierKeySet,
  verifierKeySet,
} from "./lib/verifier-key-set.js";
import { verifyCommitSignature } from "./lib/commit-signature.js";
import { resolveAttestedDeliverable } from "./lib/deliverable.js";
import {
  VERDICT_THRESHOLD,
  VERDICT_TYPES,
  buildVerdictMessage,
  classifyScore,
  nextNonce,
  verdictDomain,
} from "./lib/verdict.js";

// ─── Configuration ───────────────────────────────────────────

const COVENANT_ESCROW = CONTRACTS.TaskEscrow as Address;
const TASK_STATUS_SUBMITTED = 3;

/**
 * The reconciliation pass: a bounded sweep for work the event poll cannot see.
 *
 * `pollEvents()` reads one log (`TaskSubmitted`) inside a block window. A task
 * whose submission is older than that window, or was submitted while this process
 * was not running and whose event has since fallen out of it, produces no job at
 * all - which is how a task with a verdict recorded below the pass line sat in
 * `Submitted` with nothing looking at it.
 *
 * The window is counted in tasks, not blocks, because the escrow keeps tasks and
 * not history: `taskCount()` is the only cheap index there is. 200 newest tasks
 * covers a busy day on the live proxy and costs 200 reads a pass, which at a five
 * minute interval is nothing next to a clone and a build. A task older than the
 * window is reachable by naming it in COVENANT_RECONCILE_TASKS.
 */
const RECONCILE_STORE = "verifier_reconciled";

/** What the reconciliation pass did with one submission. */
interface ReconciledRecord {
  /**
   * The submission this record is about: the task's metaHash, which is the
   * attestation hash a verdict binds. The key is taskId + this, so a later verdict
   * on the same submission lands on the record already written for it.
   */
  submission: string;
  /** The score that record carried. */
  recorded: number;
  /** The bar that record was accepted against, which the pass line may have passed. */
  recordedThreshold?: number;
  /**
   * `handled` means the job reached a terminal state and there is nothing left to
   * do; `failed` means it did not, and the task stays visible and is retried;
   * `refused` means the verifier declined to judge the submission at all (its
   * worker is one of the verifier's own addresses), which no retry can change.
   */
  status: "handled" | "failed" | "refused";
  /**
   * For a refusal, the key set it was made under, sorted and joined. A refusal
   * stops being true when the operator changes the declaration, so the pass
   * compares this to the current set before it skips the record: same set, still
   * refused; different set, re-evaluate the task.
   */
  keySet?: string;
  /** Why the last attempt failed, in the verifier's words. */
  reason?: string;
  attempts?: number;
  /** The score this service wrote, once it has written one. */
  score?: number;
  verdictTx?: string;
  at: number;
  /** When a failed record may be tried again. */
  nextAt?: number;
  /** The block budget in force when it was tried, so a raised budget retries it. */
  blockWindow?: number;
}

const COVENANT_IDENTITY = CONTRACTS.AgentRegistry as Address;

export const ESCROW_ABI = [
  { "type": "event", "name": "TaskSubmitted", "inputs": [{ "name": "taskId", "type": "uint256", "indexed": true }, { "name": "worker", "type": "address", "indexed": true }, { "name": "deliverableHash", "type": "bytes32", "indexed": false }] },
  { "type": "event", "name": "TaskCreated", "inputs": [{ "name": "taskId", "type": "uint256", "indexed": true }, { "name": "client", "type": "address", "indexed": true }, { "name": "metaHash", "type": "bytes32", "indexed": false }] },
  { "name": "getTask", "type": "function", "stateMutability": "view", "inputs": [{ "name": "taskId", "type": "uint256" }], "outputs": [{ "name": "client", "type": "address" }, { "name": "worker", "type": "address" }, { "name": "amount", "type": "uint128" }, { "name": "deadline", "type": "uint32" }, { "name": "status", "type": "uint8" }, { "name": "disputeCount", "type": "uint8" }, { "name": "metaHash", "type": "bytes32" }] },
  { "name": "completeTask", "type": "function", "stateMutability": "nonpayable", "inputs": [{ "name": "taskId", "type": "uint256" }, { "name": "clientSignature", "type": "bytes" }], "outputs": [] },
  // The call the loop uses to move money on a failing verdict. Permissionless,
  // gated by the escrow on the task being Submitted, a verdict on record for
  // the current metaHash, and that verdict scoring below its threshold.
  { "name": "rejectByVerdict", "type": "function", "stateMutability": "nonpayable", "inputs": [{ "name": "taskId", "type": "uint256" }], "outputs": [{ "name": "refunded", "type": "uint128" }] },
  { "name": "failTask", "type": "function", "stateMutability": "nonpayable", "inputs": [{ "name": "taskId", "type": "uint256" }, { "name": "reason", "type": "bytes32" }], "outputs": [] },
  { "name": "taskCount", "type": "function", "stateMutability": "view", "inputs": [], "outputs": [{ "name": "", "type": "uint256" }] },
  // fix/thesis: a release requires a verifier-signed verdict at or above the
  // on-chain threshold, so the verifier signs and submits one before anyone can
  // complete the task.
  { "name": "submitVerdict", "type": "function", "stateMutability": "nonpayable", "inputs": [{ "name": "taskId", "type": "uint256" }, { "name": "score", "type": "uint16" }, { "name": "nonce", "type": "uint256" }, { "name": "issuedAt", "type": "uint64" }, { "name": "verifierSignature", "type": "bytes" }], "outputs": [{ "name": "passed", "type": "bool" }] },
  { "name": "hasPassingVerdict", "type": "function", "stateMutability": "view", "inputs": [{ "name": "taskId", "type": "uint256" }], "outputs": [{ "name": "", "type": "bool" }] },
  { "name": "verdictNonce", "type": "function", "stateMutability": "view", "inputs": [{ "name": "taskId", "type": "uint256" }], "outputs": [{ "name": "", "type": "uint256" }] },
  // getVerdict is deliberately not here. Its return shape depends on which escrow
  // implementation is behind the proxy (five words today, six once the queued
  // upgrade executes), and a fixed entry in this list can only describe one of
  // them. lib/verdict-record.ts reads it in either shape.
  { "name": "verifier", "type": "function", "stateMutability": "view", "inputs": [], "outputs": [{ "name": "", "type": "address" }] },
  { "name": "verificationThreshold", "type": "function", "stateMutability": "view", "inputs": [], "outputs": [{ "name": "", "type": "uint8" }] },
  { "type": "event", "name": "VerdictSubmitted", "inputs": [{ "name": "taskId", "type": "uint256", "indexed": true }, { "name": "score", "type": "uint8", "indexed": false }, { "name": "nonce", "type": "uint256", "indexed": false }, { "name": "passed", "type": "bool", "indexed": false }, { "name": "deliverableHash", "type": "bytes32", "indexed": false }] },
];

const IDENTITY_ABI = [
  { "name": "getAgent", "type": "function", "stateMutability": "view", "inputs": [{ "name": "agent", "type": "address" }], "outputs": [{ "name": "owner", "type": "address" }, { "name": "stake", "type": "uint96" }, { "name": "reputation", "type": "uint16" }, { "name": "registeredAt", "type": "uint32" }, { "name": "lastActivity", "type": "uint32" }, { "name": "active", "type": "bool" }, { "name": "metadataRoot", "type": "bytes32" }] },
  { "name": "isRegistered", "type": "function", "stateMutability": "view", "inputs": [{ "name": "agent", "type": "address" }], "outputs": [{ "name": "", "type": "bool" }] },
];


/** The escrow's portable submission record. */
const SUBMISSION_ATTESTED_EVENT = {
  type: "event",
  name: "SubmissionAttested",
  inputs: [
    { name: "taskId", type: "uint256", indexed: true },
    { name: "worker", type: "address", indexed: true },
    { name: "attestationHash", type: "bytes32", indexed: false },
    { name: "attestation", type: "bytes", indexed: false },
    { name: "repoUrl", type: "string", indexed: false },
    { name: "path", type: "string", indexed: false },
    { name: "keyMaterial", type: "bytes", indexed: false },
    { name: "workerSignature", type: "bytes", indexed: false },
  ],
} as const;

/** abi.decode of the struct the event carries. */
function decodeSubmissionStruct(encoded: `0x${string}`): SubmissionStruct {
  const values = decodeAbiParameters(
    [
      { type: "uint8" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "address" },
      { type: "address" },
      { type: "bytes20" },
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "uint8" },
      { type: "uint64" },
    ],
    encoded
  );
  return {
    version: Number(values[0]),
    taskId: values[1] as bigint,
    chainId: Number(values[2]),
    escrow: values[3] as `0x${string}`,
    worker: values[4] as `0x${string}`,
    commit: values[5] as `0x${string}`,
    repoHash: values[6] as `0x${string}`,
    pathHash: values[7] as `0x${string}`,
    artifactHash: values[8] as `0x${string}`,
    keyFingerprint: values[9] as `0x${string}`,
    keyScheme: Number(values[10]),
    issuedAt: values[11] as bigint,
  };
}

// ─── Types ───────────────────────────────────────────────────

/**
 * The two records of a submission have to agree. The attestation is what the
 * escrow's hash commits to; the submission index is what the verifier uses to
 * find the repository. If they name different repositories the submission is not
 * coherent, and scoring either one would be a guess.
 */
export function assertSubmissionCoherent(
  taskId: bigint | number,
  attested: { repoUrl: string; commit: string },
  indexedUrl?: string
): void {
  if (indexedUrl && attested.repoUrl && indexedUrl !== attested.repoUrl) {
    throw new Error(
      `task ${taskId}: the submission index names ${indexedUrl} but the attestation names ${attested.repoUrl}; refusing to score either`
    );
  }
}


/**
 * The subtree an attestation names, as something git can materialise.
 *
 * `path` in the attestation is the tree the worker says will be scored, and the
 * artifactHash is that tree's hash. Scoring the whole checkout instead makes the
 * two different things: a clean subtree cannot vouch for a poisoned sibling, and
 * a planted fixture elsewhere sinks a good subtree. Empty or "/" means the whole
 * tree, which is what submissions made before paths existed carry.
 */
export function subtreeSpec(commit: string, path: string | undefined): string | null {
  const cleaned = (path ?? "").trim();
  if (!cleaned || cleaned === "/" || cleaned === ".") return null;
  if (cleaned.startsWith("/") || cleaned.includes("..") || cleaned.includes("\\")) {
    throw new Error(`the attested path ${JSON.stringify(cleaned)} is not a path inside the repository; refusing to score it`);
  }
  return `${commit}:${cleaned}`;
}

/**
 * Materialise one tree from a clone into a clean directory, shell-free.
 *
 * git archive streams the tree and tar unpacks it; neither sees a shell, so a
 * path or commit that carries shell syntax is a git error rather than a command.
 * A tree that cannot be produced throws: falling back to the whole checkout
 * would reintroduce exactly the mismatch this exists to remove.
 */
export async function materialiseSubtree(
  repoDir: string,
  spec: string,
  destDir: string
): Promise<void> {
  mkdirSync(destDir, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const archive = spawn("git", ["-C", repoDir, "archive", "--format=tar", spec], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const untar = spawn("tar", ["-x", "-C", destDir], { stdio: ["pipe", "ignore", "pipe"] });
    let archiveErr = "";
    let untarErr = "";
    archive.stderr.on("data", (d) => (archiveErr += String(d)));
    untar.stderr.on("data", (d) => (untarErr += String(d)));
    archive.stdout.pipe(untar.stdin);
    let pending = 2;
    const done = () => {
      if (--pending > 0) return;
      if (archiveFailed) {
        reject(new Error(`the attested tree ${spec} could not be produced: ${archiveErr.trim() || "git archive failed"}`));
        return;
      }
      if (untarFailed) {
        reject(new Error(`the attested tree ${spec} could not be unpacked: ${untarErr.trim() || "tar failed"}`));
        return;
      }
      resolve();
    };
    let archiveFailed = false;
    let untarFailed = false;
    archive.on("close", (code) => {
      archiveFailed = code !== 0;
      done();
    });
    untar.on("close", (code) => {
      untarFailed = code !== 0;
      done();
    });
    archive.on("error", (err) => {
      archiveFailed = true;
      archiveErr += String(err);
      done();
    });
    untar.on("error", (err) => {
      untarFailed = true;
      untarErr += String(err);
      done();
    });
  });
}

/**
 * What the loop is allowed to do with a score.
 *
 * The escrow decides the money, not this function: a release needs a verdict on
 * chain that clears the threshold, and a rejection needs one that does not.
 * What this pins is that the loop never attempts an action the contract will
 * refuse, which is how a failing verdict ended up recording a number and
 * leaving the client's money in escrow.
 */
export type AutoDecision =
  | "release"
  | "reject"
  | "await-client"
  | "manual-review"
  | "record-only";

export function autoDecision(input: {
  verdict: "pass" | "fail" | "partial";
  verdictRecorded: boolean;
  walletIsClient: boolean;
}): AutoDecision {
  // Without a verdict on chain neither path can run: completeTask needs a
  // passing one and rejectByVerdict needs a failing one.
  if (!input.verdictRecorded) return "record-only";
  if (input.verdict === "pass") return input.walletIsClient ? "release" : "await-client";
  if (input.verdict === "fail") return "reject";
  return "manual-review";
}

/**
 * Which record the repository comes from.
 *
 * The attestation in the escrow's log is portable and comes first: a verifier on
 * another host has nothing else. The local index is only for submissions that
 * predate the attestation surface. "unresolved" is the single path that can
 * still end in the "another server" error, after the CID and literal-URL
 * attempts have also failed.
 */
export function chooseRepoUrl(
  attested: { repoUrl: string } | null,
  indexedUrl?: string
): { source: "attestation" | "index" | "unresolved"; repoUrl?: string } {
  if (attested && attested.repoUrl) return { source: "attestation", repoUrl: attested.repoUrl };
  if (indexedUrl) return { source: "index", repoUrl: indexedUrl };
  return { source: "unresolved" };
}

/**
 * The attestation must hash to the value the escrow holds for the task. A
 * mismatch refuses; it never falls back to the index, because a local entry
 * cannot rescue a signed record that says something else.
 */
export function assertAttestationMatches(
  taskId: bigint | number,
  computed: string,
  deliverableHash: string
): void {
  if (computed.toLowerCase() !== deliverableHash.toLowerCase()) {
    throw new Error(
      `task ${taskId}: the attestation in the submission log hashes to ${computed}, not to the on-chain ${deliverableHash}; refusing rather than falling back to the submission index`
    );
  }
}

/**
 * Whether a fresh score replaces the verdict already on chain. A passing verdict
 * is never lowered; a below-bar one is replaced only by a higher score.
 */
export function verdictDecision(recorded: number, threshold: number, next: number): "record" | "keep-passing" | "keep-higher" {
  // `threshold` is the bar the recorded verdict was accepted against, which on an
  // upgraded escrow can be the old 70. A 75 recorded at 70 is not a pass: the
  // escrow refuses it and, if this returned keep-passing, the verifier would never
  // record the score that would release the task. Judge the record against the pass
  // line as well as its own bar.
  if (recorded >= Math.max(threshold, VERDICT_THRESHOLD)) return "keep-passing";
  if (next <= recorded) return "keep-higher";
  return "record";
}

interface VerificationJob {
  taskId: bigint;
  worker: Address;
  deliverableHash: string;
  repoUrl: string;
  /** The commit the worker attested; the only tree a verdict may cover. */
  commit?: string;
  /** The signed submission record, once it has been read and checked. */
  attestation?: Attestation;
  /** Block the submission was mined in, so its log can be read exactly. */
  submissionBlock?: bigint;
  status: "pending" | "running" | "retrying" | "completed" | "failed";
  result?: VerificationResult;
  startedAt?: number;
  completedAt?: number;
  /** How many times verification has been attempted for this task. */
  attempts: number;
  /** Why the last attempt did not produce a verdict, in the verifier's words. */
  reason?: string;
  /** The verdict transaction, once it is on chain. */
  verdictTx?: string;
  /**
   * Set when this service refused to sign because the task's worker is one of its
   * own addresses. Nothing about that changes on a retry, so the job is closed
   * rather than re-scored.
   */
  refusedSelf?: boolean;
  /**
   * Set when the key set itself could not be read. That is a service failure, not
   * a refusal about this task: nothing is signed, no client is told its worker is
   * the verifier's, and the task is retried once the operator fixes the
   * declaration.
   */
  keySetUnreadable?: boolean;
  /** When the next attempt is due, for a job waiting on a fixable precondition. */
  retryAt?: number;
  /** Set when the reconciliation pass queued this job, so its outcome is recorded. */
  reconcileKey?: string;
  reconcileRecorded?: number;
  reconcileRecordedThreshold?: number;
}

/**
 * Failures a worker or the client can fix, so another attempt can succeed.
 *
 * Everything else is terminal. A repository that does not build or whose tests
 * fail is not in this list on purpose: the verifier scores it, it does not throw,
 * and repeating the clone cannot change the answer.
 */
const RETRYABLE_FAILURES: Array<{ pattern: RegExp; why: string }> = [
  { pattern: /is not registered/i, why: "the worker is not a registered agent yet; register it and the same submission can be verified" },
  { pattern: /not in Submitted status/i, why: "the submission was not visible yet when the event was read; a later read usually sees it" },
  { pattern: /Cannot resolve a repository/i, why: "no URL is recorded for this deliverable hash yet; a submission from the verifier's server can appear after this event" },
];

/** Delay before each retry, in order. Two retries, then the job is closed. */
const RETRY_DELAYS_MS = [15_000, 45_000];

interface VerificationResult {
  score: number;
  verdict: "pass" | "fail" | "partial";
  summary: string;
  evidenceHash: string;
  /** fail / inconclusive / pass — the band the score encodes. */
  band?: string;
  /** The gate that failed, when the deliverable did not clear the bar. */
  failedGates?: string[];
  /**
   * What the criterion check was able to do with the brief. `checked` means the
   * deliverable was compared to what the task asked for; anything else means it
   * was not, and the record says which.
   */
  brief?: { status: string; reason: string; note: string };
}

// ─── Rate Limiter ────────────────────────────────────────────

class ConcurrencyLimiter {
  private running = 0;
  private maxConcurrent: number;
  private queue: (() => void)[] = [];

  constructor(maxConcurrent: number = 5) {
    this.maxConcurrent = maxConcurrent;
  }

  async acquire(): Promise<void> {
    if (this.running < this.maxConcurrent) {
      this.running++;
      return;
    }
    return new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.running++;
        resolve();
      });
    });
  }

  release(): void {
    this.running--;
    if (this.queue.length > 0) {
      this.queue.shift()!();
    }
  }
}

// ─── Auto-Verifier ───────────────────────────────────────────

export class AutoVerifier {
  private publicClient: any;
  private walletClient?: any;
  private rpcUrl: string;
  private privateKey?: string;
  /** The chain the RPC serves, resolved at start; every write is signed for it. */
  private chain: Chain;
  private limiter: ConcurrencyLimiter;
  /** One signer, one write at a time: two jobs must never take the same nonce. */
  private writes = new SignerQueue();
  private jobs: Map<number, VerificationJob> = new Map();
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private lastProcessedBlock: bigint = 0n;
  private running = false;
  /** Score a deliverable must reach before this service signs a passing verdict. */
  private threshold: number = VERDICT_THRESHOLD;
  /** The reconciliation pass, and the records it has already handled. */
  private reconcileInterval: ReturnType<typeof setInterval> | null = null;
  private reconciling = false;
  /** Where the round-robin scan of the window got to. */
  private scanCursor = 0;
  /** A pass that could not finish waits this long; zero after a clean pass. */
  private passBackoffMs = 0;
  private nextPassAt = 0;
  /**
   * `${taskId}:${submission}` -> what the pass did with that submission, where the
   * second part is the task's metaHash, the attestation hash a verdict binds. One
   * entry per submission, so a later verdict on the same deliverable - the service's
   * own re-score included - finds the record instead of starting again. The pass
   * writes an entry only when a job finishes, never when it is queued: a task it can
   * see and cannot score has to stay visible rather than being consumed silently.
   */
  private reconciledRecords: Map<string, ReconciledRecord> = new Map();

  constructor(config: {
    rpcUrl?: string;
    privateKey?: string;
    pollIntervalMs?: number;
    maxConcurrent?: number;
    scoreThreshold?: number;
    /** A client to read through instead of building one; the tests pass a stub. */
    publicClient?: unknown;
  } = {}) {
    this.rpcUrl = config.rpcUrl || process.env.BASE_SEPOLIA_RPC_URL || process.env.RPC_URL || "https://sepolia.base.org";
    this.privateKey = config.privateKey;
    // The chain is the configured one, and every write is signed for it. The
    // wallet client is built in start(), once the RPC has said which chain it
    // actually serves: a hardcoded baseSepolia signed every verdict for the
    // wrong chain id on any other network.
    this.chain = CHAIN;

    // Every endpoint, in order, with a log line naming the one that answered.
    const urls = rpcUrls();
    // One JSON-RPC request per group of reads where the provider takes a batch.
    // The reconciliation pass reads a slice of tasks at a time, and 200 sequential
    // round trips every five minutes is what a rate-limited endpoint throttles.
    // COVENANT_RPC_BATCH=0 turns it off for a provider that refuses batches.
    const batch = process.env.COVENANT_RPC_BATCH === "0" ? false : { wait: 8 };
    this.publicClient =
      config.publicClient ??
      createPublicClient({
        chain: this.chain,
        transport: (config: unknown) =>
          failoverTransport(
            urls.map((u) => http(u, { timeout: 15_000, batch })(config as never)),
            urls
          ) as never,
      });

    this.threshold = config.scoreThreshold ?? VERDICT_THRESHOLD;
    this.limiter = new ConcurrencyLimiter(config.maxConcurrent || 5);
  }

  /** Publish the job table so an operator can see why a task was not scored. */
  private publishJobs(): void {
    try {
      const rows = Array.from(this.jobs.values())
        .sort((a, b) => Number(b.taskId) - Number(a.taskId))
        .slice(0, 50)
        .map((j) => ({
          taskId: Number(j.taskId),
          worker: j.worker,
          status: j.status,
          attempts: j.attempts,
          score: j.result?.score,
          verdict: j.result?.verdict,
          reason: j.reason,
          retryAt: j.retryAt ? new Date(j.retryAt).toISOString() : undefined,
          repoUrl: j.repoUrl || undefined,
          updatedAt: j.completedAt ?? j.startedAt ?? Date.now(),
        }));
      saveStore("verifier_jobs", { updatedAt: Date.now(), running: this.running, jobs: rows });
    } catch (e) {
      console.error("[AutoVerifier] Could not publish the job table:", e);
    }
  }

  // ─── Lifecycle ──────────────────────────────────────────────

  async start(pollIntervalMs: number = 15000): Promise<void> {
    if (this.running) return;

    // Resolve the chain from the RPC, and only sign when it is the configured
    // one. A mismatch is reported and the verifier runs read-only: a verdict
    // signed for another chain id is a verdict nobody can verify, and the
    // transaction would be rejected by the node anyway.
    let rpcChainId: number;
    try {
      rpcChainId = await this.publicClient.getChainId();
    } catch (e) {
      console.error("[AutoVerifier] Cannot read the RPC's chain id; refusing to sign:", e);
      return;
    }
    if (rpcChainId !== CHAIN.id) {
      console.error(
        `[AutoVerifier] Refusing to sign: configured chain is ${CHAIN.id}, the RPC serves ${rpcChainId}. Running read-only.`
      );
      this.privateKey = undefined;
    } else {
      this.chain = await getConnectedChain();
    }
    if (this.privateKey) {
      const account = privateKeyToAccount(this.privateKey as `0x${string}`);
      this.walletClient = createWalletClient({
        account,
        chain: this.chain,
        transport: http(this.rpcUrl),
      });
    }

    this.running = true;
    console.error("[AutoVerifier] Starting...");
    console.error(`[AutoVerifier] Chain: ${this.chain.id}`);
    console.error(`[AutoVerifier] Poll interval: ${pollIntervalMs}ms`);
    console.error(`[AutoVerifier] Wallet: ${this.walletClient ? "configured" : "read-only"}`);

    // The declaration the refusal depends on. An operator has to be able to see
    // whether VERIFIER_KEY_SET was read at all: an empty set covers only the
    // signing address, and looks exactly like a set nobody declared.
    try {
      const set = verifierKeySet(this.walletClient?.account?.address as string | undefined);
      console.error(`[AutoVerifier] Verifier key set: ${describeVerifierKeySet(set)}`);
    } catch (e) {
      console.error(
        `[AutoVerifier] Verifier key set unreadable, so no verdict will be signed: ${e instanceof Error ? e.message : e}`
      );
    }

    // Get current block as starting point
    // Start behind the tip, not at it. A task submitted while the RPC was
    // failing was never seen: the poll resumed past its event and the task sat
    // Submitted with nobody looking. A lookback window catches what was missed
    // without replaying the whole chain.
    const tip = await this.publicClient.getBlockNumber();
    const lookback = BigInt(process.env.COVENANT_LOOKBACK_BLOCKS ?? 6000);
    this.lastProcessedBlock = tip > lookback ? tip - lookback : 0n;

    // Poll for events
    this.pollInterval = setInterval(async () => {
      if (!this.running) return;
      try {
        await this.pollEvents();
      } catch (e) {
        console.error("[AutoVerifier] Poll error:", e);
      }
    }, pollIntervalMs);

    console.error(`[AutoVerifier] Started. Waiting for TaskSubmitted events... (rpc: ${describeRpcServing()})`);

    // The poll can only see events inside the lookback window, and only the ones it
    // has not seen before. A task that is already stranded - submitted long ago, or
    // submitted while this process was down - is invisible to it. The reconciliation
    // pass reads the escrow's state instead, so it finds those without being told
    // which ones to look for.
    this.loadReconciled();
    const reconcileMs = Number(process.env.COVENANT_RECONCILE_INTERVAL_MS ?? 300_000);
    void this.reconcile();
    this.reconcileInterval = setInterval(() => {
      if (!this.running) return;
      void this.reconcile();
    }, reconcileMs);
    console.error(
      `[AutoVerifier] Reconciliation every ${Math.round(reconcileMs / 1000)}s over the newest ` +
        `${Number(process.env.COVENANT_RECONCILE_WINDOW ?? 200)} tasks` +
        `${process.env.COVENANT_RECONCILE_TASKS ? ` plus ${process.env.COVENANT_RECONCILE_TASKS}` : ""}.`
    );

  }

  stop(): void {
    this.running = false;
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.reconcileInterval) {
      clearInterval(this.reconcileInterval);
      this.reconcileInterval = null;
    }
    this.publishJobs();
    console.error("[AutoVerifier] Stopped.");
  }

  // ─── Event Polling ─────────────────────────────────────────

  private async pollEvents(): Promise<void> {
    const currentBlock = await this.publicClient.getBlockNumber();
    if (currentBlock <= this.lastProcessedBlock) return;

    const events = await this.publicClient.getLogs({
      address: COVENANT_ESCROW,
      event: ESCROW_ABI[0] as any,
      fromBlock: this.lastProcessedBlock + 1n,
      toBlock: currentBlock,
    });

    this.lastProcessedBlock = currentBlock;

    for (const event of events) {
      const { taskId, worker, deliverableHash } = event.args;
      console.error(`[AutoVerifier] TaskSubmitted: taskId=${taskId}, worker=${worker}`);

      // Skip if already processing
      if (this.jobs.has(Number(taskId))) {
        console.error(`[AutoVerifier] Task ${taskId} already being processed, skipping.`);
        continue;
      }

      if (!taskId || !worker || !deliverableHash) continue;

      // Queue verification
      this.queueVerification(taskId, worker, `0x${deliverableHash.slice(2)}`, event.blockNumber);
    }
  }

  // ─── Reconciliation ────────────────────────────────────────

  /**
   * Find tasks the event poll will never hand us, and queue them.
   *
   * Everything about this pass is bounded: a window of the newest tasks, one read
   * per task, and a cap on how many jobs one pass may add. A task outside the
   * window is not lost, it is out of scope for the automatic pass - naming it in
   * COVENANT_RECONCILE_TASKS examines it on the next pass regardless of age, and
   * `verifier-bot.ts pending` lists what is in Submitted for an operator who would
   * rather look first.
   */
  private async reconcile(): Promise<void> {
    if (!this.running || this.reconciling) return;
    if (Date.now() < this.nextPassAt) return;
    this.reconciling = true;
    try {
      const { queued, examined } = await this.findStrandedTasks();
      this.passBackoffMs = 0;
      this.nextPassAt = 0;
      if (queued > 0) {
        console.error(`[AutoVerifier] Reconciliation: examined ${examined} task(s), queued ${queued} re-score(s).`);
      }
    } catch (e) {
      // A pass that could not read the window is not a pass that found nothing. It
      // says so, consumes nothing, and waits longer before trying again - a provider
      // that is throttling this service does not need it to retry on the same cadence.
      const reason = e instanceof Error ? e.message : String(e);
      const throttled = /429|rate.?limit|too many requests|timed? ?out|ETIMEDOUT|ECONNRESET|socket hang up|50[234]/i.test(reason);
      const base = Math.max(Number(process.env.COVENANT_RECONCILE_INTERVAL_MS ?? 300_000), 60_000);
      this.passBackoffMs = Math.min(this.passBackoffMs ? this.passBackoffMs * 2 : base, 3_600_000);
      this.nextPassAt = Date.now() + this.passBackoffMs;
      console.error(
        `[AutoVerifier] Reconciliation pass did not finish (${throttled ? "throttled or unreachable" : "read failed"}): ${reason}. ` +
          `No task was consumed by it; next pass in ${Math.round(this.passBackoffMs / 1000)}s.`
      );
    } finally {
      this.reconciling = false;
    }
  }

  private async findStrandedTasks(): Promise<{ queued: number; examined: number }> {
    const windowSize = Number(process.env.COVENANT_RECONCILE_WINDOW ?? 200);
    const scanBudget = Number(process.env.COVENANT_RECONCILE_SCAN ?? 50);
    const batchSize = Math.max(1, Number(process.env.COVENANT_RECONCILE_BATCH ?? 10));
    const maxJobs = Number(process.env.COVENANT_RECONCILE_MAX ?? 10);
    // The event poll reads the newest COVENANT_LOOKBACK_BLOCKS of TaskSubmitted
    // logs, so a submission still inside that window is one the poll is about to
    // hand this service itself. A task with no verdict is left alone until it is
    // well past the window: the grace is twice the lookback by default, and
    // COVENANT_RECONCILE_GRACE_BLOCKS overrides it. The gate below says why a
    // verdictless task is ever scored at all.
    const graceBlocks = BigInt(
      process.env.COVENANT_RECONCILE_GRACE_BLOCKS ?? Number(process.env.COVENANT_LOOKBACK_BLOCKS ?? 6000) * 2
    );
    const named = (process.env.COVENANT_RECONCILE_TASKS ?? "")
      .split(",")
      .map((v) => Number(v.trim()))
      .filter((v) => Number.isInteger(v) && v > 0);

    const count = Number(await this.readEscrow<bigint>("taskCount", []));

    // A slice of the window per pass, round robin. The cost of one pass is bounded
    // by COVENANT_RECONCILE_SCAN whatever the window is, and every task in the
    // window is looked at once every ceil(window / scan) passes.
    const oldest = Math.max(1, count - windowSize + 1);
    const span = Math.max(0, count - oldest + 1);
    const ids: number[] = [];
    if (span > 0) {
      const take = Math.min(scanBudget, span);
      for (let i = 0; i < take; i++) ids.push(oldest + ((this.scanCursor + i) % span));
      this.scanCursor = (this.scanCursor + take) % span;
    }
    for (const id of named) if (!ids.includes(id)) ids.push(id);

    let queued = 0;
    let examined = 0;
    for (let start = 0; start < ids.length; start += batchSize) {
      const chunk = ids.slice(start, start + batchSize);
      // Concurrent, so a transport that batches puts the group in one request.
      const tasks = await Promise.all(chunk.map((id) => this.readEscrow<any>("getTask", [BigInt(id)])));
      examined += chunk.length;

      for (let i = 0; i < chunk.length; i++) {
        if (queued >= maxJobs) break;
        const taskId = chunk[i];
        const live = tasks[i];
        if (Number(live[4]) !== TASK_STATUS_SUBMITTED) continue;

        // A task already being worked on needs nothing from this pass.
        const inFlight = this.jobs.get(taskId);
        if (inFlight && inFlight.status !== "completed" && inFlight.status !== "failed") continue;

        const passing = await this.readEscrow<boolean>("hasPassingVerdict", [BigInt(taskId)]);
        if (passing) continue;

        const nonce = Number(await this.readEscrow<bigint>("verdictNonce", [BigInt(taskId)]));

        // Found once per task: the verdictless path needs the submission's block to
        // date it, and the job needs the same block to read its attestation.
        let submissionBlock: bigint | undefined;
        let submissionBlockKnown = false;

        // One attempt per submission, keyed by what a verdict binds: the task's
        // metaHash is the submission's attestation hash, so taskId + metaHash names
        // this submission and nothing else. The key used to carry the verdict nonce,
        // and a re-score writes the next nonce - so the pass saw a new key on every
        // cycle, scored the same deliverable again and again, and wrote a verdict
        // transaction each time for a score that had already been decided. One
        // submission gets one attempt: the case this pass exists for is a recorded
        // verdict below a bar that has since moved, and one re-score settles it. A
        // deliverable that comes back below the line twice is a fail, and scoring it
        // a third time is not diligence. A record whose job finished is not scored
        // again; a record whose job failed is said out loud every cycle and tried
        // again when it is due.
        const submission = String(live[6]);
        const key = `${taskId}:${submission}`;
        const prior = this.reconciledRecords.get(key);
        // A refusal is terminal while the declaration that produced it stands: the
        // worker is one of the verifier's own addresses, so a re-score would pay for
        // a clone and a suite to reach the same refusal. It is not terminal forever:
        // the one thing that makes a refusal stop being true is the operator fixing
        // the key set, so a record made under a different set is re-evaluated here
        // instead of skipped.
        if (prior?.status === "handled") continue;
        if (prior?.status === "refused") {
          const current = this.currentKeySet();
          if (!declarationChanged(prior.keySet, current)) continue;
          console.error(
            `[AutoVerifier] Reconciliation: task ${taskId} was refused under ${prior.keySet ?? "(unrecorded set)"}, ` +
              `the declaration is now ${current ?? "(unreadable)"}; re-evaluating it.`
          );
        }
        if (prior?.status === "failed") {
          const budgetChanged = prior.blockWindow !== this.reconcileBlockWindow();
          const due = prior.nextAt !== undefined && Date.now() >= prior.nextAt;
          if (!budgetChanged && !due) {
            console.error(
              `[AutoVerifier] Reconciliation: task ${taskId} is still stranded - ` +
                `recorded ${prior.recorded} at threshold ${prior.recordedThreshold ?? "?"}, pass line ${this.threshold}, hasPassingVerdict false - ` +
                `and attempt ${prior.attempts ?? 1} at ${new Date(prior.at).toISOString()} failed: ${prior.reason}. ` +
                `Next attempt ${prior.nextAt ? `after ${new Date(prior.nextAt).toISOString()}` : "on the next pass"}.`
            );
            continue;
          }
        }

        // A Submitted task with no verdict is stranded, not routed to somebody else.
        // The escrow has one verifier address for the whole contract (`setVerifier`)
        // and no per-task routing anywhere: TaskStorage carries no verifier field and
        // createTask takes only worker, amount, deadline and metaHash. So a
        // verdictless submission is never waiting for "a verifier somebody chose" -
        // it is work the one verifier never picked up, and nothing else can move it:
        // claimVerifiedTask and completeTask both require a verdict that is present
        // and passing (CovenantEscrow._requirePassingVerdict), and the escrow has no
        // timeout path for a Submitted task with neither. Left alone it is stuck for
        // the client and the worker permanently.
        //
        // It is still not scored on sight. The poll reads the newest
        // COVENANT_LOOKBACK_BLOCKS of TaskSubmitted logs, and a submission inside
        // that window is one the poll is about to pick up itself: scoring it here
        // would run the same deliverable twice and write two verdicts for one
        // submission. So the pass waits until the submission is
        // COVENANT_RECONCILE_GRACE_BLOCKS old - comfortably past the poll's window -
        // and only then finishes what the poll can no longer see. A task whose
        // submission log is not found within COVENANT_RECONCILE_BLOCK_WINDOW is past
        // any grace period and is dated as old.
        if (nonce === 0) {
          submissionBlock = await this.submissionBlockFor(taskId);
          submissionBlockKnown = true;
          if (submissionBlock !== undefined) {
            const tip = await this.publicClient.getBlockNumber();
            if (tip - submissionBlock < graceBlocks) continue;
          }
        }

        const previous = await this.readEscrow<{ score: number; threshold: number }>("getVerdict", [BigInt(taskId)]);
        const recorded = Number(previous.score);
        const recordedThreshold = Number(previous.threshold);

        // The decision was the escrow's, not this service's: hasPassingVerdict
        // false. The score, the bar it was judged against and the pass line are all
        // printed, because they can disagree and a line naming the wrong one sends
        // a reader looking at the wrong thing.
        console.error(
          `[AutoVerifier] Reconciliation: task ${taskId} is Submitted and hasPassingVerdict is false - ` +
            `recorded ${recorded} at threshold ${recordedThreshold}, pass line ${this.threshold} - re-scoring the deliverable.`
        );

        // The attestation log lives in the block the submission was mined in, and a
        // reconciliation job has no event to carry that block. Find it the same way
        // the poll would have, inside the budget the search is allowed - unless the
        // verdictless path above already looked it up to date the task.
        if (!submissionBlockKnown) submissionBlock = await this.submissionBlockFor(taskId);
        // Not awaited: the pass must not hold itself open for a clone and a build.
        void this.queueVerification(BigInt(taskId), live[1] as Address, `0x${live[6].slice(2)}`, submissionBlock, {
          key,
          recorded,
          recordedThreshold,
        }).catch((e) =>
          console.error(`[AutoVerifier] Task ${taskId}: could not queue its re-score:`, e instanceof Error ? e.message : e)
        );
        queued++;
      }
    }
    return { queued, examined };
  }

  /**
   * One read, no swallowing.
   *
   * A pass that catches a failed read and carries on reports a window it did not
   * read as complete, which is the same silent-consumption failure the record
   * store had, one layer down. A failure here aborts the pass and the caller
   * backs off.
   */
  private async readEscrow<T>(functionName: string, args: unknown[]): Promise<T> {
    return (await this.publicClient.readContract({
      address: COVENANT_ESCROW,
      abi: ESCROW_ABI,
      functionName,
      args,
    })) as T;
  }

  /**
   * The block a task's submission was mined in.
   *
   * The attestation is event-only: the escrow stores the submission hash, not the
   * repository, the path or the key, so the log is the one record of them and a
   * job without its block cannot read it. The poll has the block because the event
   * it acted on carried it; a reconciliation job does not, and the task it is
   * looking at is by definition one whose submission may be older than the poll's
   * lookback. Using that same window here would leave exactly the oldest tasks
   * unresolvable - the ones this pass exists for - so the search has its own,
   * wider budget and walks backwards in chunks until it finds the submission.
   */
  private async submissionBlockFor(taskId: number): Promise<bigint | undefined> {
    const CHUNK = 50_000n;
    const budget = BigInt(process.env.COVENANT_RECONCILE_BLOCK_WINDOW ?? 200_000);
    try {
      const tip = await this.publicClient.getBlockNumber();
      let to = tip;
      const floor = tip > budget ? tip - budget : 0n;
      while (to >= floor) {
        const from = to > CHUNK && to - CHUNK > floor ? to - CHUNK : floor;
        const logs = await this.publicClient.getLogs({
          address: COVENANT_ESCROW,
          event: SUBMISSION_ATTESTED_EVENT,
          args: { taskId: BigInt(taskId) },
          fromBlock: from,
          toBlock: to,
        });
        if (logs.length > 0) return logs[0].blockNumber;
        if (from === floor) break;
        to = from;
      }
      console.error(
        `[AutoVerifier] Task ${taskId}: no submission log within ${budget} blocks of the tip; ` +
          `raise COVENANT_RECONCILE_BLOCK_WINDOW or name the task and resubmit from this server.`
      );
      return undefined;
    } catch (e) {
      console.error(
        `[AutoVerifier] Task ${taskId}: could not find its submission block:`,
        e instanceof Error ? e.message : e
      );
      return undefined;
    }
  }

  private loadReconciled(): void {
    try {
      const store = loadStore<Record<string, ReconciledRecord>>(RECONCILE_STORE, {});
      for (const [key, record] of Object.entries(store)) this.reconciledRecords.set(key, record);
      const handled = Object.values(store).filter((r) => r.status === "handled").length;
      const refused = Object.values(store).filter((r) => r.status === "refused").length;
      const failed = Object.keys(store).length - handled - refused;
      if (Object.keys(store).length > 0) {
        console.error(
          `[AutoVerifier] Reconciliation store: ${handled} record(s) handled, ` +
            `${refused} refused (not retried unless the key set changes), ${failed} failed and still being retried.`
        );
      }
    } catch (e) {
      console.error("[AutoVerifier] Could not read the reconciliation store:", e instanceof Error ? e.message : e);
    }
  }

  /**
   * Write down what became of a job the reconciliation pass queued.
   *
   * Only a finished job is recorded. Marking the record at queue time is what made
   * a task the pass could see but not score disappear: the entry existed, so every
   * later pass skipped it, naming it did not help, and raising the block budget did
   * not either. A failure is now kept with its reason, logged on every pass, and
   * retried on a widening delay - or immediately when the budget that made it fail
   * has changed.
   */
  private noteReconciledOutcome(
    job: VerificationJob,
    status: "handled" | "failed" | "refused",
    reason?: string
  ): void {
    const key = job.reconcileKey;
    if (!key) return;
    const previous = this.reconciledRecords.get(key);
    const attempts = (previous?.attempts ?? 0) + 1;
    const delays = [5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000];
    const record: ReconciledRecord = {
      submission: key.slice(key.lastIndexOf(":") + 1),
      recorded: job.reconcileRecorded ?? previous?.recorded ?? 0,
      recordedThreshold: job.reconcileRecordedThreshold ?? previous?.recordedThreshold,
      status,
      reason,
      ...(status === "refused" ? { keySet: this.currentKeySet() } : {}),
      attempts,
      score: job.result?.score,
      verdictTx: job.verdictTx,
      at: Date.now(),
      nextAt: status === "failed" ? Date.now() + (delays[Math.min(attempts, delays.length) - 1] ?? delays[0]) : undefined,
      blockWindow: this.reconcileBlockWindow(),
    };
    this.reconciledRecords.set(key, record);
    try {
      const store = loadStore<Record<string, ReconciledRecord>>(RECONCILE_STORE, {});
      store[key] = record;
      saveStore(RECONCILE_STORE, store);
    } catch (e) {
      console.error("[AutoVerifier] Could not write the reconciliation store:", e instanceof Error ? e.message : e);
    }
  }

  /**
   * The declared key set as it stands now, sorted and joined, or undefined when it
   * cannot be read. Compared against the set recorded with a refusal, so a fixed
   * declaration re-opens the tasks the broken one closed.
   */
  private currentKeySet(): string | undefined {
    try {
      const address = this.walletClient?.account?.address as string | undefined;
      return [...verifierKeySet(address)].sort().join(",");
    } catch {
      return undefined;
    }
  }

  /** The block budget the submission-log search uses; a change retries failed records. */
  private reconcileBlockWindow(): number {
    return Number(process.env.COVENANT_RECONCILE_BLOCK_WINDOW ?? 200_000);
  }

  // ─── Verification Queue ────────────────────────────────────

  private async queueVerification(
    taskId: bigint,
    worker: Address,
    deliverableHash: string,
    blockNumber?: bigint,
    reconcile?: { key: string; recorded: number; recordedThreshold: number }
  ): Promise<void> {
    const job: VerificationJob = {
      taskId,
      worker,
      deliverableHash,
      repoUrl: "",
      status: "pending",
      attempts: 0,
      submissionBlock: blockNumber,
      reconcileKey: reconcile?.key,
      reconcileRecorded: reconcile?.recorded,
      reconcileRecordedThreshold: reconcile?.recordedThreshold,
    };

    this.jobs.set(Number(taskId), job);

    // Acquire concurrency slot
    await this.limiter.acquire();

    // Run verification in background
    this.runVerification(job).finally(() => {
      this.limiter.release();
    });
  }

  // ─── Verification Pipeline ─────────────────────────────────

  private async runVerification(job: VerificationJob): Promise<void> {
    job.status = "running";
    job.attempts += 1;
    job.startedAt = job.startedAt ?? Date.now();
    job.retryAt = undefined;
    this.publishJobs();

    console.error(`[AutoVerifier] Verifying task ${job.taskId}...`);

    try {
      // Do not spend a clone and a suite on a task that already has its answer.
      // A lookback window re-delivers events for tasks that were finished while
      // the loop was down, and scoring those again is work with no outcome.
      const live = await readWithRetry(
        () =>
          this.publicClient.readContract({
            address: COVENANT_ESCROW,
            abi: ESCROW_ABI,
            functionName: "getTask",
            args: [job.taskId],
          }) as Promise<readonly [Address, Address, bigint, number, number, number, `0x${string}`]>
      ).catch(() => null);
      if (live && Number(live[4]) !== TASK_STATUS_SUBMITTED) {
        console.error(`[AutoVerifier] Task ${job.taskId}: status ${Number(live[4])}, not Submitted; nothing to verify.`);
        job.status = "completed";
        job.reason = `already at status ${Number(live[4])}`;
        this.publishJobs();
        return;
      }

      // Step 1: the worker must be a registered, staked agent. Shared with the
      // bot so the two signing paths cannot disagree about who may be paid.
      await assertWorkerRegistered(this.publicClient as never, COVENANT_IDENTITY as `0x${string}`, job.worker as `0x${string}`);

      // Step 2: Validate task exists and is in Submitted status
      const task = await this.publicClient.readContract({
        address: COVENANT_ESCROW,
        abi: ESCROW_ABI,
        functionName: "getTask",
        args: [job.taskId],
      }) as any;

      const status = Number(task.status ?? task[4]);
      if (status !== 3) { // 3 = Submitted
        throw new Error(`Task ${job.taskId} is not in Submitted status (status=${status})`);
      }

      // Step 3: the repository the worker attested. The escrow carries the
      // submission itself now - repoUrl, path, key material and signature - so the
      // chain is the record and this server's local index is only the older path.
      // Reading it from the log first is what makes a submission from any server
      // resolvable; the index lookup stays as the fallback for tasks submitted
      // before the attestation surface.
      const attestation = await this.resolveAttestation(job);
      const chosen = chooseRepoUrl(attestation, lookupDeliverable(job.deliverableHash)?.url);

      if (chosen.source === "attestation") {
        job.repoUrl = chosen.repoUrl!;
        // Step 3b: the commit the worker attested. Without it the clone below
        // scores the branch tip, so a worker could attest a reviewed commit,
        // push another, and be paid for the second.
        job.attestation = attestation ?? undefined;
        job.commit = attestation!.struct.commit.replace(/^0x/, "");
      } else if (chosen.source === "index") {
        // A submission from before the escrow carried attestations. There is no
        // attested commit to pin, and the job log says which path was taken.
        job.repoUrl = chosen.repoUrl!;
        console.error(
          `[AutoVerifier] Task ${job.taskId}: no submission attestation on record, using the local index (legacy submission)`
        );
      } else {
        // Neither record has it: the only path that can still fail as "another
        // server", after the CID and literal-URL attempts.
        job.repoUrl = await this.resolveRepoUrl(job.deliverableHash);
      }

      // Step 4: Run verification pipeline
      const result = await this.verifyRepo(job.repoUrl, job.taskId, job.commit, attestation ?? undefined, job.submissionBlock);

      // Step 5: Auto-approve or reject based on score
      if (this.walletClient) {
        await this.autoDecide(job, result);
      } else {
        console.error(`[AutoVerifier] Score: ${result.score}/100 (${result.verdict})`);
        console.error(`[AutoVerifier] No wallet configured — skipping auto-decision.`);
      }

      if (job.refusedSelf) {
        // Terminal by policy, not by failure: the deliverable was scored and the
        // verifier will not judge it. Recorded as refused, with the declaration it
        // was refused under, so the pass reports it instead of scoring it again,
        // and re-evaluates it if the declaration changes.
        job.status = "failed";
        job.completedAt = Date.now();
        // A job the event poll created carries no reconciliation key, and the
        // record is what stops the pass scoring this submission again. Synthesise
        // the same key the pass uses: taskId + the submission hash a verdict binds.
        if (!job.reconcileKey) job.reconcileKey = `${job.taskId}:${job.deliverableHash}`;
        this.noteReconciledOutcome(job, "refused", job.reason);
        this.publishJobs();
        console.error(`[AutoVerifier] Task ${job.taskId}: closed without a verdict. ${job.reason ?? ""}`);
        return;
      }

      if (job.keySetUnreadable) {
        // A service failure, not a refusal: the task is not at fault and its client
        // is not told it is. Recorded as failed so the pass picks it up again on its
        // backoff once the operator fixes the declaration.
        job.status = "failed";
        job.completedAt = Date.now();
        if (!job.reconcileKey) job.reconcileKey = `${job.taskId}:${job.deliverableHash}`;
        this.noteReconciledOutcome(job, "failed", job.reason);
        this.publishJobs();
        console.error(
          `[AutoVerifier] Task ${job.taskId}: no verdict signed, the verifier's key set is unreadable. ${job.reason ?? ""}`
        );
        return;
      }

      job.status = "completed";
      job.result = result;
      job.reason = undefined;
      job.completedAt = Date.now();
      this.noteReconciledOutcome(job, "handled");
      this.publishJobs();

      const duration = (job.completedAt - job.startedAt!) / 1000;
      console.error(`[AutoVerifier] Task ${job.taskId} verified: ${result.score}/100 (${result.verdict}) in ${duration.toFixed(1)}s`);

    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      job.reason = reason;
      const retryable = RETRYABLE_FAILURES.find((r) => r.pattern.test(reason));
      const delay = RETRY_DELAYS_MS[job.attempts - 1];

      // A precondition the worker can fix gets another attempt; a deliverable
      // that cannot be scored does not. Retrying forever would burn the server's
      // only verifier slot on a job that will never succeed, so the retries are
      // bounded and the reason stays on the job either way.
      if (retryable && delay !== undefined) {
        job.status = "retrying";
        job.retryAt = Date.now() + delay;
        job.completedAt = undefined;
        console.error(
          `[AutoVerifier] Task ${job.taskId}: attempt ${job.attempts} failed (${reason}). ` +
            `Retrying in ${Math.round(delay / 1000)}s because ${retryable.why}.`
        );
        this.publishJobs();
        setTimeout(() => {
          if (!this.running) return;
          this.runVerification(job).catch((err) =>
            console.error(`[AutoVerifier] Task ${job.taskId} retry failed to start:`, err)
          );
        }, delay);
        return;
      }

      job.status = "failed";
      job.completedAt = Date.now();
      this.noteReconciledOutcome(job, "failed", reason);
      console.error(
        `[AutoVerifier] Task ${job.taskId} failed${retryable ? " (retries exhausted)" : ""}:`,
        reason
      );
      this.publishJobs();
    }
  }

  // ─── Repo URL Resolution ───────────────────────────────────

  private async resolveRepoUrl(hash: string): Promise<string> {
    // 1. A literal URL (older submissions put the URL in the bytes32 as-is).
    if (hash.startsWith("https://github.com/")) {
      return hash;
    }

    // 2. The URL this server recorded for exactly this hash when the worker
    //    submitted through corven_task. This is the path a tool submission
    //    takes: the escrow stores keccak256(url), and the index maps it back.
    const recorded = lookupDeliverable(hash);
    if (recorded?.url) {
      console.error(`[AutoVerifier] Deliverable ${hash.slice(0, 10)}… resolved from the submission index: ${recorded.url}`);
      return recorded.url;
    }

    // 3. An IPFS CID whose document names the repository.
    try {
      const response = await fetch(`https://gateway.pinata.cloud/ipfs/${hash}`, {
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) {
        const data = await response.json() as any;
        if (data.repoUrl) return data.repoUrl;
        if (data.url) return data.url;
      }
    } catch {}

    // 4. Fallback: treat the hash as a URL.
    if (hash.startsWith("http")) {
      return hash;
    }

    throw new Error(
      `Cannot resolve a repository for deliverable ${hash}: this submission was made on another server. ` +
        `The escrow stores only keccak256(deliverable) — a bytes32 — and the URL that hash stands for is recorded ` +
        `in the submitting server's local index, which this verifier cannot read. ` +
        `An IPFS CID is the portable form: a CID is resolvable from any gateway, so submit that instead when the ` +
        `verifier runs elsewhere. To verify this task here, have the worker resubmit from the server that runs the ` +
        `verifier with corven_task({ action: 'submit', deliverableHash: '<github url>' }).`
    );
  }

  // ─── Verification Runner ───────────────────────────────────

  /**
   * Score a submitted deliverable.
   *
   * The scoring itself lives in lib/verify.ts so that this service and the
   * corven_verify tool cannot drift apart. Before, this class averaged five
   * static greps of its own and the tool averaged nine of its own, which is how
   * the same repository could be a pass in one place and a partial in the other.
   */
  /**
   * The commit from the submission attestation, checked against the hash the
   * escrow holds AND against the URL the submission index recorded. Two records
   * that disagree mean the submission is not coherent, so it is refused rather
   * than resolved in favour of either one.
   */
  /**
   * The signed submission record for a task, read from the escrow's own log.
   *
   * The log is the record: a verifier on another host has nothing else, and the
   * local index is not consulted here on purpose. A submission that predates the
   * escrow carrying attestations has no record to check, and guessing from a
   * local file is how a worker gets paid for a repository they never touched.
   */
  private async resolveAttestation(job: VerificationJob): Promise<Attestation | null> {
    const fromChain = await this.readAttestationLog(job);
    // No record: a submission from before the escrow carried attestations. The
    // caller falls back to the index, and says so.
    if (!fromChain) return null;

    assertAttestationMatches(job.taskId, hashStruct(fromChain.struct), job.deliverableHash);
    // The index is only allowed to disagree when the attestation is what we
    // score; a disagreement refuses rather than picking a side.
    assertSubmissionCoherent(
      job.taskId,
      { repoUrl: fromChain.repoUrl, commit: fromChain.struct.commit.replace(/^0x/, "") },
      lookupDeliverable(job.deliverableHash)?.url
    );
    await verifyAttestation(fromChain);
    return fromChain;
  }

  /** The SubmissionAttested log for this task, if the escrow emitted one. */
  private async readAttestationLog(job: VerificationJob): Promise<Attestation | null> {
    if (job.submissionBlock === undefined) return null;
    try {
      const logs = await this.publicClient.getLogs({
        address: COVENANT_ESCROW,
        event: SUBMISSION_ATTESTED_EVENT,
        args: { taskId: job.taskId },
        fromBlock: job.submissionBlock,
        toBlock: job.submissionBlock,
      });
      const log = logs[0];
      if (!log) return null;
      const args = log.args as unknown as {
        attestation: `0x${string}`;
        repoUrl: string;
        path: string;
        keyMaterial: `0x${string}`;
        workerSignature: `0x${string}`;
      };
      return attestationFromEvent({
        struct: decodeSubmissionStruct(args.attestation),
        repoUrl: args.repoUrl,
        path: args.path,
        keyMaterial: args.keyMaterial,
        workerSignature: args.workerSignature,
      });
    } catch (e) {
      console.error(
        `[AutoVerifier] Task ${job.taskId}: could not read the submission log:`,
        e instanceof Error ? e.message : e
      );
      return null;
    }
  }

  private async verifyRepo(
    repoUrl: string,
    taskId: bigint,
    commit?: string,
    attestation?: Attestation,
    submissionBlock?: bigint
  ): Promise<VerificationResult> {
    // Validate URL (anchored; the clone below is shell-free)
    assertSafeRepoUrl(repoUrl);

    const tmpDir = `/tmp/covenant-auto-verify-${taskId}-${Date.now()}`;
    const cleanup = () => {
      try {
        if (existsSync(tmpDir)) {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      } catch {}
    };

    try {
      // Clone (shallow, single branch, no prompts). Everything that executes the
      // worker's code afterwards runs inside lib/sandbox.ts.
      const clone = await runCommand("git", ["clone", "--quiet", "--no-checkout", repoUrl, tmpDir], {
        timeoutMs: 60000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
      });
      if (clone.status !== 0) throw new Error(`git clone failed: ${clone.stderr.trim().slice(0, 200)}`);
      if (!commit) throw new Error("no attested commit to check out");
      const checkout = await runCommand("git", ["-C", tmpDir, "checkout", "--quiet", commit], {
        timeoutMs: 60000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
      });
      if (checkout.status !== 0) throw new Error(`git checkout failed: ${checkout.stderr.trim().slice(0, 200)}`);
      const head = (await runForOutput("git", ["-C", tmpDir, "rev-parse", "HEAD"])) ?? "";
      if (head.toLowerCase() !== commit.toLowerCase()) {
        throw new Error(`checked out ${head}, not the attested commit ${commit}`);
      }

      // The tree that was scored has to be the tree the attestation named. The
      // commit id alone is not enough: this is the value a stranger recomputes
      // with `git rev-parse <commit>:<path>` before trusting the record.
      if (attestation) {
        const spec = attestation.path ? `${commit}:${attestation.path}` : `${commit}^{tree}`;
        const treeId = (await runForOutput("git", ["-C", tmpDir, "rev-parse", spec], { timeoutMs: 15000 })) ?? "";
        const actual = keccak256(toBytes(treeId.toLowerCase()));
        if (actual.toLowerCase() !== attestation.struct.artifactHash.toLowerCase()) {
          throw new Error(
            `the tree at ${spec} is ${actual}, not the ${attestation.struct.artifactHash} the attestation carries; refusing to score a different tree`
          );
        }

        // And the commit has to be signed by the key the attestation names. A
        // signature that verifies under some other key proves nothing about who
        // wrote this work, so it is refused rather than noted.
        await verifyCommitSignature({
          repoDir: tmpDir,
          commit,
          keyMaterial: attestation.keyMaterial,
          keyScheme: attestation.struct.keyScheme,
        });
      }

      // The tree gate has to answer for the commit, not for the directory. Read
      // the committed paths here, in the clone with its .git, before anything is
      // built: after a build, a dist the verifier produced is indistinguishable
      // from one the worker committed, which is how every Node deliverable with
      // a build step came back at 45 for shipping dist it never shipped.
      const committedFiles = attestation
        ? committedPathsAt(tmpDir, commit, attestation.path)
        : undefined;

      // Score the tree the attestation bound, not the checkout around it. The
      // artifactHash above proves which tree was attested; scoring anything else
      // would judge a different thing than the worker signed for.
      let scoringDir = tmpDir;
      let scoringCleanup: (() => void) | null = null;
      if (attestation) {
        const spec = subtreeSpec(commit, attestation.path);
        if (spec) {
          const subtreeDir = `${tmpDir}-subtree`;
          await materialiseSubtree(tmpDir, spec, subtreeDir);
          scoringDir = subtreeDir;
          scoringCleanup = () => {
            try {
              rmSync(subtreeDir, { recursive: true, force: true });
            } catch {}
          };
        }
      }

      // ── the brief: is this the document the task was created with ──
      // Two halves, neither trusted on its own. The chain says what the client
      // committed to - TaskBriefBound in this submission's own block, or the
      // TaskCreated log for a task from before that event existed. The tree is
      // only the channel the bytes arrive by. The comparison is the point: a
      // brief edited after creation hashes to something else and the run is
      // refused as brief_unbound instead of scored against the edited text.
      const commitment = await readBriefCommitment(this.publicClient as never, {
        escrow: COVENANT_ESCROW as `0x${string}`,
        taskId,
        submissionBlock,
      });
      const delivered = readBriefFromTree(scoringDir, process.env.COVENANT_BRIEF_PATH);
      const briefText = delivered ? delivered.bytes.toString("utf8") : undefined;
      if (commitment.status === "found") {
        const binding = bindBrief(delivered?.bytes, commitment.commitment);
        console.error(
          `[AutoVerifier] Task ${taskId}: brief ${commitment.commitment.hash} from ${describeCommitment(commitment.commitment)}; ` +
            (binding.status === "bound"
              ? `the tree's ${delivered?.path} hashes to it`
              : `${binding.reason}: ${binding.detail}`)
        );
      } else {
        // No commitment reached. That is not the same as a task with no brief:
        // an old task can be outside the block window, and a reader that cannot
        // tell the two apart reports a pass it never checked. This run says
        // which one it is and does not claim to have bound anything.
        console.error(`[AutoVerifier] Task ${taskId}: no brief commitment reached - ${commitment.detail}`);
      }

      let report;
      try {
        report = await scoreRepository(scoringDir, {
          repoUrl,
          commit,
          // The brief's own bytes when the tree carries them, so the criterion
          // review reads the document the commitment is over. Without one the
          // engine is told nothing, and reports that it had no brief rather than
          // that a fabricated `task <id>` named nothing.
          ...(briefText !== undefined ? { requirements: briefText, brief: delivered!.bytes } : {}),
          ...(commitment.status === "found" ? { briefCommitment: commitment.commitment } : {}),
          committedFiles,
        });
      } finally {
        scoringCleanup?.();
      }

      if (report.briefReview && report.briefReview.status !== "checked") {
        console.warn(`[AutoVerifier] Task ${taskId}: brief not checked (${report.briefReview.reason}): ${report.briefReview.note}`);
      }

      return {
        score: report.score,
        verdict: report.verdict,
        summary: report.summary,
        evidenceHash: report.evidenceHash,
        band: report.band,
        // A gate that could not be evaluated is not a gate that failed: listing it
        // here would tell the client its deliverable failed something nobody judged.
        failedGates: report.gates.filter((g) => !g.passed && g.evaluated !== false).map((g) => g.id),
        ...(report.briefReview
          ? { brief: { status: report.briefReview.status, reason: report.briefReview.reason, note: report.briefReview.note } }
          : {}),
      };
    } finally {
      cleanup();
    }
  }

  // ─── Verdict ───────────────────────────────────────────────

  /**
   * Sign an EIP-712 verdict with the verifier key and submit it to the escrow.
   *
   * Returns false when this service is not the escrow's verifier (or no wallet is
   * configured), in which case nothing can release the task and the client is told.
   */
  private async submitVerdictForJob(job: VerificationJob, result: VerificationResult): Promise<boolean> {
    if (!this.walletClient || !this.walletClient.account) return false;
    const walletAddr = (this.walletClient.account.address as Address).toLowerCase();

    // The off-chain half of the two-address gap: this wallet must not sign a
    // verdict for a worker it also holds. The escrow compares the signer to
    // task.worker and task.client (CovenantEscrow.sol:661) and can see nothing
    // past that, so an operator with a verifier key and a worker address would
    // otherwise pass its own work. See mcp/src/lib/verifier-key-set.ts.
    //
    // Two different failures live here and they must not be merged. An unreadable
    // declaration is the service's problem and applies to every task; a refusal is
    // a statement about this one task. Merging them (as the first version did) let
    // one typo in the env refuse every task permanently and tell every client its
    // worker was the verifier's own address, which is false.
    let keySet: string[];
    try {
      keySet = verifierKeySet(walletAddr);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(
        `[AutoVerifier] Task ${job.taskId}: VERIFIER_KEY_SET is unreadable, so no verdict can be signed: ${reason}`
      );
      job.reason = `verifier misconfigured: ${reason}`;
      job.keySetUnreadable = true;
      return false;
    }

    try {
      assertWorkerOutsideKeySet(job.worker, keySet);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(`[AutoVerifier] Task ${job.taskId}: refusing to sign. ${reason}`);
      job.reason = reason;
      // Permanent, and marked as such: the caller closes the job instead of
      // letting the reconciliation pass pay for the same score again.
      job.refusedSelf = true;
      return false;
    }

    try {
      const verifierAddr = (await this.publicClient.readContract({
        address: COVENANT_ESCROW,
        abi: ESCROW_ABI,
        functionName: "verifier",
      })) as Address;
      if (!verifierAddr || verifierAddr === "0x0000000000000000000000000000000000000000") {
        console.error(`[AutoVerifier] Task ${job.taskId}: escrow has no verifier configured.`);
        return false;
      }
      if (verifierAddr.toLowerCase() !== walletAddr) {
        console.error(`[AutoVerifier] Task ${job.taskId}: wallet ${walletAddr} is not the escrow verifier ${verifierAddr}.`);
        return false;
      }

      const previousNonce = (await this.publicClient.readContract({
        address: COVENANT_ESCROW,
        abi: ESCROW_ABI,
        functionName: "verdictNonce",
        args: [job.taskId],
      })) as bigint;

      // A recorded verdict below the bar must not make an honest task unsolvable,
      // and a passing verdict must never be lowered.
      let nonce = previousNonce;
      if (previousNonce > 0n) {
        const previous = await readVerdictRecord(
          this.publicClient as never,
          COVENANT_ESCROW,
          job.taskId,
        );
        const decision = verdictDecision(Number(previous.score), Number(previous.threshold), result.score);
        if (decision !== "record") {
          console.error(
            `[AutoVerifier] Task ${job.taskId}: keeping the recorded verdict (${previous.score}/${previous.threshold}); not replacing it with ${result.score}/100 (${decision}).`
          );
          return true;
        }
      }

      const chainId = await this.publicClient.getChainId();
      const message = buildVerdictMessage({
        taskId: job.taskId,
        worker: job.worker,
        deliverableHash: job.deliverableHash as `0x${string}`,
        score: result.score,
        nonce: nextNonce(nonce),
        issuedAt: BigInt(Math.floor(Date.now() / 1000)),
      });

      const signature = await this.walletClient.signTypedData({
        account: this.walletClient.account,
        domain: verdictDomain(chainId, COVENANT_ESCROW),
        types: VERDICT_TYPES,
        primaryType: "Verdict",
        message,
      });

      const walletClient = this.walletClient;
      // A throttled endpoint is a transport failure, not a lost verdict: the
      // transaction never reached the chain, so it is resent with backoff. The
      // free Base Sepolia endpoint answered "Too Many Requests" once and the
      // verdict was dropped, leaving a scored task nobody could pay; the nonce
      // retry alone never covered a 429 because it only looks for nonce races.
      const write = await writeWithRetry(
        () =>
          sendSerialised<Hash>(
            this.writes,
            () =>
              walletClient.writeContract({
                address: COVENANT_ESCROW,
                abi: ESCROW_ABI,
                functionName: "submitVerdict",
                args: [message.taskId, message.score, message.nonce, message.issuedAt, signature],
                chain: this.chain,
                account: walletClient.account,
              }),
            // One attempt inside the queue: the loop below already retries the
            // nonce races this would have retried, so nesting the two would
            // multiply broadcasts per verdict. Six attempts is the bound.
            { attempts: 1 }
          ),
        {
          attempts: 6,
          baseDelayMs: 1000,
          maxDelayMs: 20_000,
          onAttempt: (n, kind, err) =>
            console.error(
              `[AutoVerifier] Task ${job.taskId}: verdict write attempt ${n} failed (${kind}): ${err instanceof Error ? err.message : err}`
            ),
        }
      );
      if (!write.ok) throw write.error;
      const hash = write.value;

      job.verdictTx = hash;
      console.error(`[AutoVerifier] Task ${job.taskId}: verdict ${message.score}/100 submitted (${result.verdict}). TX: ${hash}`);
      return true;
    } catch (e) {
      // A write can land and still throw: the node broadcast it and the response
      // was lost, so the retry reverts VerdictNonceUsed. That is the same bug in
      // the other direction - a verdict reported as lost while it sits on chain.
      // Read the record before saying anything.
      try {
        const recorded = await readVerdictRecord(this.publicClient as never, COVENANT_ESCROW, job.taskId);
        if (recorded && BigInt(recorded.nonce ?? 0) > 0n && Number(recorded.score) === result.score) {
          console.error(
            `[AutoVerifier] Task ${job.taskId}: the verdict ${result.score}/100 is already on chain (nonce ${recorded.nonce}); the write landed and only its response was lost.`
          );
          job.verdictTx = job.verdictTx ?? "recorded, hash lost";
          return true;
        }
      } catch {
        /* the read is a courtesy: if it fails, the error below still stands */
      }
      // A verdict that did not reach the chain is a task that can never be paid.
      console.error(
        `[AutoVerifier] Task ${job.taskId}: VERDICT NOT ON CHAIN. The score is real and the money cannot move without it: ${e instanceof Error ? e.message : e}`
      );
      notifyAgent(job.worker, "verification_pending", `Task #${job.taskId} was scored but the verdict could not be recorded on chain, so payment cannot release. The verifier is retrying.`, Number(job.taskId));
      return false;
    }
  }

  /** The client-signed completion, with the same retry rule as the live path. */
  // ─── Auto-Decision ─────────────────────────────────────────

  private async autoDecide(job: VerificationJob, result: VerificationResult): Promise<void> {
    if (!this.walletClient || !this.walletClient.account) {
      console.error(`[AutoVerifier] No wallet — cannot auto-decide task ${job.taskId}`);
      return;
    }

    try {
      // Read task to get client address
      const task = await this.publicClient.readContract({
        address: COVENANT_ESCROW,
        abi: ESCROW_ABI,
        functionName: "getTask",
        args: [job.taskId],
      }) as readonly [Address, Address, bigint, number, number, number, `0x${string}`];
      const taskClient = task[0] as Address;
      const walletAddr = this.walletClient.account.address as Address;

      // The escrow will not release money on a score alone any more: it needs a
      // verifier-signed verdict on chain. Sign and submit it first, whatever the
      // verdict is, so the outcome is recorded either way.
      const verdictRecorded = await this.submitVerdictForJob(job, result);
      if (!verdictRecorded) {
        // Neither a release nor a rejection can run without a verdict on chain,
        // so say that once and stop rather than attempting a call that reverts.
        console.error(`[AutoVerifier] Task ${job.taskId}: verdict not submitted, cannot act on the score.`);
        if (job.keySetUnreadable) {
          // A service failure, said as one. It applies to every task this verifier
          // sees, not to this submission, and it is not a judgement.
          notifyAgent(taskClient, "verification_pending", `Task #${job.taskId} scored ${result.score}/100 (${result.verdict.toUpperCase()}) but the verifier cannot sign any verdict right now: its own key set (VERIFIER_KEY_SET) is unreadable, which is a verifier-side misconfiguration and not a judgement about this submission. Nothing has been recorded; the task stays in escrow until the operator fixes it.`, Number(job.taskId));
          return;
        }
        if (job.refusedSelf) {
          // Not a signing failure: the verifier declined on purpose, because the
          // task's worker is an address it holds. Telling the client to wait for
          // "the verifier address to sign" would blame the wrong thing.
          notifyAgent(taskClient, "verification_pending", `Task #${job.taskId} scored ${result.score}/100 (${result.verdict.toUpperCase()}) and the verifier refused to sign a verdict for it: the task's worker address is one of the verifier's own addresses, so signing would be the verifier passing its own work. That refusal is permanent; the verdict will not be signed and this task will not be retried.`, Number(job.taskId));
          return;
        }
        notifyAgent(taskClient, "verification_pending", `Task #${job.taskId} scored ${result.score}/100 (${result.verdict.toUpperCase()}) but no on-chain verdict could be recorded, so the escrow cannot release or reject it. The escrow verifier address must sign the verdict.`, Number(job.taskId));
        return;
      }

      const walletIsClient = walletAddr.toLowerCase() === taskClient.toLowerCase();
      const decision = autoDecision({ verdict: result.verdict, verdictRecorded, walletIsClient });

      if (decision === "await-client") {
        console.error(`[AutoVerifier] Task ${job.taskId}: Score ${result.score}/100 PASS, but wallet ${walletAddr} is not task client ${taskClient}. Cannot auto-approve. Client must approve manually.`);
        notifyAgent(taskClient, "verification_pending", `Task #${job.taskId} scored ${result.score}/100 (PASS) and the verdict is on chain. Your wallet must approve the release. Call corven_task({ action: 'verify', taskId: ${job.taskId}, confirm: true })`, Number(job.taskId));
        return;
      }

      if (decision === "release") {
        // This branch cannot run for a task this service judged, and the escrow is
        // why: submitVerdict refuses a verifier that is a party to the task
        // (VerifierIsParty), so the wallet that signed the verdict can never also
        // be the task's client. Calling completeTask from here would revert and the
        // client would never learn why, so the outcome is the same as "await-client"
        // and it says so. The release is one client signature, by design.
        console.error(
          `[AutoVerifier] Task ${job.taskId}: score ${result.score}/100 PASS and the verdict is on chain, but this wallet cannot complete its own verdict's task (VerifierIsParty). The client's signature is required.`
        );
        notifyAgent(taskClient, "verification_pending", `Task #${job.taskId} scored ${result.score}/100 (PASS) and the verdict is on chain. Release needs your signature: the escrow refuses a verdict from a verifier that is a party to the task, so the verifier can record the pass but not move the money. Call corven_task({ action: 'verify', taskId: ${job.taskId}, confirm: true })`, Number(job.taskId));
      } else if (decision === "reject") {
        // rejectByVerdict, not failTask. failTask is restricted to the owner,
        // arbitration and settlement, so the verifier calling it could only ever
        // revert Unauthorized: the score landed on chain and the client's money
        // stayed in escrow with nothing moving it. rejectByVerdict is the call
        // written for this, and the escrow enforces its own gate on it (task
        // Submitted, a verdict on record for the current metaHash, score below
        // that verdict's threshold), so it cannot release a passing task.
        const rejectClient = this.walletClient;
        const write = await writeWithRetry(
          () =>
            sendSerialised(this.writes, () =>
              rejectClient.writeContract({
                address: COVENANT_ESCROW,
                abi: ESCROW_ABI,
                functionName: "rejectByVerdict",
                args: [job.taskId],
                chain: this.chain,
                account: rejectClient.account,
              })
            ),
          { onAttempt: (n, kind, err) => console.error(`[AutoVerifier] Task ${job.taskId}: rejection attempt ${n} failed (${kind}): ${err instanceof Error ? err.message : err}`) }
        );
        if (!write.ok) {
          console.error(
            `[AutoVerifier] Task ${job.taskId}: verdict recorded but the rejection did not land (${write.kind}): ${write.error}. The client's funds are still in escrow.`
          );
          notifyAgent(taskClient, "verification_pending", `Task #${job.taskId} scored ${result.score}/100 (FAIL) and the verdict is on chain, but the automatic rejection did not land. Your funds are still in escrow. Call corven_task({ action: 'settle_dispute', taskId: ${job.taskId} }) or contact the operator.`, Number(job.taskId));
          return;
        }
        const hash = write.value;

        console.error(`[AutoVerifier] Task ${job.taskId} REJECTED (${result.score}/100), client refunded. TX: ${hash}`);
        notifyAgent(taskClient, "task_rejected", `Task #${job.taskId} auto-rejected (${result.score}/100). Deliverable did not meet quality threshold; your payment was refunded. TX: ${hash}`, Number(job.taskId));
        notifyAgent(job.worker, "task_rejected", `Task #${job.taskId} was rejected (${result.score}/100). Deliverable did not meet quality threshold.`, Number(job.taskId));
      } else {
        // "manual-review": a partial score is neither a release nor a rejection.
        console.error(`[AutoVerifier] Task ${job.taskId} PARTIAL (${result.score}/100) — flagged for manual review. Client must approve or reject.`);
        notifyAgent(taskClient, "verification_review", `Task #${job.taskId} scored ${result.score}/100 (borderline). Needs manual review. Call corven_task({ action: 'verify', taskId: ${job.taskId} }) to approve or reject.`, Number(job.taskId));
      }
    } catch (e) {
      console.error(`[AutoVerifier] Auto-decision failed for task ${job.taskId}:`, e instanceof Error ? e.message : e);
    }
  }

  // ─── Status ─────────────────────────────────────────────────

  getStatus(): {
    running: boolean;
    activeJobs: number;
    completedJobs: number;
    failedJobs: number;
    lastProcessedBlock: bigint;
  } {
    const jobs = Array.from(this.jobs.values());
    return {
      running: this.running,
      activeJobs: jobs.filter(j => j.status === "running").length,
      completedJobs: jobs.filter(j => j.status === "completed").length,
      failedJobs: jobs.filter(j => j.status === "failed").length,
      lastProcessedBlock: this.lastProcessedBlock,
    };
  }

  getJob(taskId: number): VerificationJob | undefined {
    return this.jobs.get(taskId);
  }
}


