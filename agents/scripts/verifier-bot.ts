/**
 * COVENANT VerifierBot
 * =====================
 *
 * The verifier's operator entry point: score a deliverable with the real engine,
 * write the evidence record, and — when a verifier key is present — sign and
 * submit the verdict the escrow releases money against.
 *
 * The scoring itself is not here. It lives in `mcp/src/lib/verify.ts`
 * (`scoreRepository`), which is the same engine the MCP's `corven_verify` tool
 * and the background auto-verifier run. This file only drives it, so there is
 * exactly one scoring scheme in the repository and no second set of thresholds
 * to drift out of step with the contract.
 *
 * TWO TIERS (unchanged):
 * - Public (free): standard verification, community SLA
 * - Premium (paid): priority verification, guaranteed SLA <1hr, private results
 *
 * Premium subscriptions are handled off-chain via Stripe/subscription service.
 * Contract-level verification is permissionless - anyone can call verifyTask().
 * Premium tier provides infrastructure guarantees and privacy.
 *
 * USAGE
 *   npx tsx scripts/verifier-bot.ts verify <path-or-git-url> [--out report.json]
 *   npx tsx scripts/verifier-bot.ts pending
 *   npx tsx scripts/verifier-bot.ts public [--repo <path-or-git-url>]
 *   npx tsx scripts/verifier-bot.ts premium [--repo <path-or-git-url>] [--submit <taskId>]
 *
 * The engine must be built first: `npm run build` (mcp/dist/lib/verify.js).
 */

import { existsSync, readFileSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { baseSepolia } from "viem/chains";
import { resolveEscrowAddress } from "../lib/escrow-config.js";
import { assertWorkerRegistered } from "../../mcp/src/lib/worker-registration.js";
import {
  assertWorkerOutsideKeySet,
  describeVerifierKeySet,
  verifierKeySet,
} from "../../mcp/src/lib/verifier-key-set.js";
import { privateKeyToAccount } from "viem/accounts";

// ─── Environment ─────────────────────────────────────────────

/**
 * The repo's own .env, read without a dependency. The old file called
 * dotenv.config({ path: "../.env" }), which only worked when the process was
 * started from agents/, and agents/ has no package.json to declare dotenv in.
 */
function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf-8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, "");
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

/** Walk up from cwd until the directory that holds the monorepo's packages. */
function findRepoRoot(start = process.cwd()): string {
  let dir = resolve(start);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "mcp", "package.json")) && existsSync(join(dir, "agents"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(start);
}

const REPO_ROOT = findRepoRoot();
loadEnvFile(join(REPO_ROOT, ".env"));
loadEnvFile(join(REPO_ROOT, "agents", ".env"));

// Configuration
const CONFIG = {
  // The escrow this bot signs for, and only that one: no default, because a
  // stale default is a green proof of the wrong deployment.
  escrow: resolveEscrowAddress() as Address,
  /** CovenantIdentity, for the worker-registration check both paths share. */
  identity: (process.env.COVENANT_IDENTITY || "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf") as Address,
  rpc: process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org",
  /** How many of the newest tasks `pending` reads back through. */
  pendingLookback: Number(process.env.PENDING_LOOKBACK || 50),

  // Premium tier configuration
  premium: {
    enabled: process.env.PREMIUM_MODE === "true",
    maxVerificationTimeMs: 60 * 60 * 1000, // 1 hour SLA
    priorityQueue: true,
    privateResults: true,
  },

  // Public tier configuration
  public: {
    maxVerificationTimeMs: 24 * 60 * 60 * 1000, // 24 hours
    priorityQueue: false,
    privateResults: false,
  },
};

/** TaskStatus.Submitted — the only state a verdict is accepted for. */
const STATUS_SUBMITTED = 3;

// ─── Engine types (mirrored, not imported: the engine is plain ESM in dist) ──

interface EngineGate {
  id: string;
  passed: boolean;
  weight: number;
  detail: string;
  reason?: string;
}

interface EngineSignal {
  id: string;
  points: number;
  max: number;
  detail: string;
}

interface EngineCommand {
  step: "install" | "build" | "test";
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  output: string;
}

interface EngineSecret {
  file: string;
  line: number;
  rule: string;
  excerpt: string;
}

interface EngineResult {
  score: number;
  verdict: "pass" | "fail" | "partial";
  band: "fail" | "inconclusive" | "pass";
  gates: EngineGate[];
  signals: EngineSignal[];
  summary: string;
  recommendations: string[];
  evidenceHash: string;
  engineVersion: string;
  repoUrl: string;
  commit: string | null;
  metrics: Record<string, number | string | boolean>;
  deliverableHash: string;
  commands: EngineCommand[];
  secretFindings: EngineSecret[];
  inconclusiveReason?: string;
}

interface EngineModule {
  scoreRepository: (dir: string, options: Record<string, unknown>) => EngineResult;
  cloneRepo: (url: string, commit?: string) => string;
  assertSafeRepoUrl: (url: string) => void;
  ENGINE_VERSION: string;
}

interface VerifyOptions {
  requirements?: string;
  depth?: "quick" | "standard" | "deep";
  commit?: string;
  install?: boolean;
}

interface PendingTask {
  taskId: bigint;
  client: Address;
  worker: Address;
  deliverableHash: Hex;
  deadline: number;
}

interface SubmitOutcome {
  status: "submitted" | "not_submitted";
  reason: string;
  txHash?: Hex;
  score?: number;
  nonce?: bigint;
}

// ─── Engine loader ───────────────────────────────────────────

const ENGINE_PATH = join(REPO_ROOT, "mcp", "dist", "lib", "verify.js");

async function loadEngine(): Promise<EngineModule> {
  if (!existsSync(ENGINE_PATH)) {
    throw new Error(
      `the verifier engine is not built: ${ENGINE_PATH} is missing. Run \`npm run build\` at the repo root first.`
    );
  }
  return (await import(pathToFileURL(ENGINE_PATH).href)) as EngineModule;
}

const DELIVERABLE_PATH = join(REPO_ROOT, "mcp", "dist", "lib", "deliverable.js");

/**
 * The deliverable a task is being paid for, resolved from its attestation and
 * checked against the hash the escrow holds. Signing a verdict for anything else
 * pays a worker for a tree nobody reviewed.
 */
async function resolveAttested(taskId: bigint, onChainHash: string): Promise<{ repoUrl: string; commit: string }> {
  if (!existsSync(DELIVERABLE_PATH)) {
    throw new Error(`the deliverable store is not built: ${DELIVERABLE_PATH} is missing`);
  }
  const lib = (await import(pathToFileURL(DELIVERABLE_PATH).href)) as {
    resolveAttestedDeliverable: (id: bigint, hash: string) => { repoUrl: string; commit: string };
  };
  return lib.resolveAttestedDeliverable(taskId, onChainHash);
}

function escrowAbi(): unknown[] {
  const path = join(REPO_ROOT, "agents", "abis", "CovenantEscrow.json");
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as { abi?: unknown[] } | unknown[];
  return Array.isArray(parsed) ? parsed : (parsed.abi ?? []);
}

// ─── VerifierBot ─────────────────────────────────────────────

/**
 * VerifierBot Class
 * Handles automated verification of completed tasks.
 */
class VerifierBot {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected publicClient: any;
  // viem's client type does not narrow across the account union; the call sites
  // are checked by the escrow's simulation before anything is written.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protected walletClient: any;
  protected account: ReturnType<typeof privateKeyToAccount> | null;
  protected isPremium: boolean;
  private abi: unknown[];

  constructor(premiumKey?: Hex) {
    this.publicClient = createPublicClient({
      chain: baseSepolia,
      transport: http(CONFIG.rpc),
    });

    this.isPremium = !!premiumKey;
    this.abi = escrowAbi();

    if (premiumKey) {
      this.account = privateKeyToAccount(premiumKey);
      this.walletClient = createWalletClient({
        account: this.account,
        chain: baseSepolia,
        transport: http(CONFIG.rpc),
      });
    } else {
      this.account = null;
      this.walletClient = null;
    }
  }

  /**
   * Tasks sitting in Submitted, newest first.
   *
   * Read from the escrow's own state rather than an indexer: taskCount(), then
   * getTask(id) over the newest window. It costs one RPC call per task and it
   * cannot be stale, which is what a verifier wants more than speed.
   */
  /** One task, read from the escrow. */
  async getTask(taskId: bigint): Promise<{ worker: string; deliverableHash: string; status: number }> {
    const task = (await this.publicClient.readContract({
      address: CONFIG.escrow,
      abi: this.abi,
      functionName: "getTask",
      args: [taskId],
    })) as Record<string, unknown> | unknown[];
    const asRecord = task as Record<string, unknown>;
    const deliverableHash = String(asRecord.metaHash ?? (Array.isArray(task) ? task[5] : ""));
    return {
      worker: String(asRecord.worker ?? (Array.isArray(task) ? task[2] : "")),
      deliverableHash,
      status: Number(asRecord.status ?? (Array.isArray(task) ? task[4] : 0)),
    };
  }

  async getPendingTasks(): Promise<PendingTask[]> {
    const count = (await this.publicClient.readContract({
      address: CONFIG.escrow,
      abi: this.abi,
      functionName: "taskCount",
    })) as bigint;

    const oldest =
      count > BigInt(CONFIG.pendingLookback) ? count - BigInt(CONFIG.pendingLookback) : 0n;
    const pending: PendingTask[] = [];

    for (let id = count; id > oldest; id--) {
      const task = (await this.publicClient.readContract({
        address: CONFIG.escrow,
        abi: this.abi,
        functionName: "getTask",
        args: [id],
      })) as {
        client: Address;
        worker: Address;
        status: number | bigint;
        metaHash: Hex;
        deadline: number | bigint;
      };
      if (Number(task.status) !== STATUS_SUBMITTED) continue;
      pending.push({
        taskId: id,
        client: task.client,
        worker: task.worker,
        deliverableHash: task.metaHash,
        deadline: Number(task.deadline),
      });
    }
    return pending;
  }

  /** Score a local tree or a git URL with the engine. */
  async verifyRepo(target: string, options: VerifyOptions = {}): Promise<EngineResult> {
    const engine = await loadEngine();
    const isUrl = /^https:\/\//.test(target);
    let dir = resolve(target);
    let clone: string | null = null;

    if (isUrl) {
      engine.assertSafeRepoUrl(target);
      clone = await engine.cloneRepo(target, options.commit);
      dir = clone;
    }

    try {
      return engine.scoreRepository(dir, {
        repoUrl: target,
        requirements: options.requirements ?? "",
        depth: options.depth ?? "standard",
        ...(options.commit ? { commit: options.commit } : {}),
        ...(options.install === false ? { install: false } : {}),
      });
    } finally {
      if (clone) rmSync(clone, { recursive: true, force: true });
    }
  }

  /**
   * Sign and submit the verdict for a task.
   *
   * The escrow only moves money on a verdict signed by its `verifier` address
   * over Verdict(taskId, worker, deliverableHash, score, nonce, issuedAt). That
   * key is the one thing this file cannot invent, so with no VERIFIER_PRIVATE_KEY
   * it stops here and says so; it never reports a submission that did not happen.
   */
  async submitVerdict(taskId: bigint, result: EngineResult, attestation?: string): Promise<SubmitOutcome> {
    const threshold = Number(
      (await this.publicClient.readContract({
        address: CONFIG.escrow,
        abi: this.abi,
        functionName: "verificationThreshold",
      })) as number
    );

    if (result.score < threshold) {
      return {
        status: "not_submitted",
        reason: `score ${result.score} is below the escrow threshold ${threshold}; the verdict would revert`,
        score: result.score,
      };
    }

    if (!this.walletClient || !this.account) {
      return {
        status: "not_submitted",
        reason:
          "VERIFIER_PRIVATE_KEY is not set, so no verdict can be signed. The score and evidence record above are real; nothing was sent to the chain.",
        score: result.score,
      };
    }

    // Past the wallet check the signing address is fixed, and it is the first
    // entry of the key set below whether or not anyone declared it.
    const signingAddress = this.account.address;

    const task = (await this.publicClient.readContract({
      address: CONFIG.escrow,
      abi: this.abi,
      functionName: "getTask",
      args: [taskId],
    })) as { worker: Address; metaHash: Hex; status: number | bigint };

    // One operator can hold two addresses: the key that signs and the address
    // that submitted. The escrow compares the signer to task.worker and
    // task.client (CovenantEscrow.sol:661) and cannot see past that, so a worker
    // in this verifier's own key set is the one self-judging case left to this
    // software. Refuse it here, before anything is signed, and say what it is:
    // a rule this verifier keeps, not a binding the chain enforces.
    try {
      assertWorkerOutsideKeySet(task.worker, verifierKeySet(signingAddress));
    } catch (err) {
      return {
        status: "not_submitted",
        reason: err instanceof Error ? err.message : String(err),
        score: result.score,
      };
    }

    // The escrow pays any worker address; the stake is what makes a worker
    // accountable. The same check the auto-verifier applies, from the same
    // implementation, so neither path can sign for a worker the other refuses.
    try {
      await assertWorkerRegistered(
        this.publicClient as never,
        CONFIG.identity as `0x${string}`,
        task.worker as `0x${string}`
      );
    } catch (err) {
      // A refusal, not a crash: the run is over and nothing was signed.
      return {
        status: "not_submitted",
        reason: err instanceof Error ? err.message : String(err),
        score: result.score,
      };
    }

    if (Number(task.status) !== STATUS_SUBMITTED) {
      return {
        status: "not_submitted",
        reason: `task ${taskId} is not in Submitted (status ${Number(task.status)}); a verdict is not accepted in that state`,
        score: result.score,
      };
    }

    // The score has to belong to the deliverable the escrow will pay for. The
    // task names one hash of one attestation; the run scored one commit. If
    // either differs, signing would release money for work nobody scored.
    if (!result.commit) {
      return {
        status: "not_submitted",
        reason:
          "the scored tree has no resolved commit (it is not a git checkout), so the deliverable cannot be attested",
        score: result.score,
      };
    }
    if (!attestation) {
      return {
        status: "not_submitted",
        reason:
          "no deliverable attestation was supplied (--attestation covenant://repo?url=...&commit=...), so the score cannot be bound to the task",
        score: result.score,
      };
    }
    const attestationHash = keccak256(toBytes(attestation));
    if (attestationHash.toLowerCase() !== task.metaHash.toLowerCase()) {
      return {
        status: "not_submitted",
        reason: `the attestation hashes to ${attestationHash}, not to the task's ${task.metaHash}; refusing to sign`,
        score: result.score,
      };
    }
    const attestedCommit = new URLSearchParams(attestation.slice(attestation.indexOf("?") + 1)).get("commit") ?? "";
    if (attestedCommit.toLowerCase() !== result.commit.toLowerCase()) {
      return {
        status: "not_submitted",
        reason: `the attestation names commit ${attestedCommit || "(none)"} but the scored tree is ${result.commit}; refusing to sign`,
        score: result.score,
      };
    }

    const nonce = (await this.publicClient.readContract({
      address: CONFIG.escrow,
      abi: this.abi,
      functionName: "verdictNonce",
      args: [taskId],
    })) as bigint;
    const issuedAt = BigInt(Math.floor(Date.now() / 1000));

    const verdict = {
      taskId,
      worker: task.worker,
      deliverableHash: task.metaHash,
      score: result.score,
      nonce: nonce + 1n,
      issuedAt,
    } as const;

    try {
      const signature = await this.walletClient.signTypedData({
        account: this.account,
        domain: {
          name: "CovenantEscrow",
          version: "5",
          chainId: baseSepolia.id,
          verifyingContract: CONFIG.escrow,
        },
        types: {
          Verdict: [
            { name: "taskId", type: "uint256" },
            { name: "worker", type: "address" },
            { name: "deliverableHash", type: "bytes32" },
            { name: "score", type: "uint16" },
            { name: "nonce", type: "uint256" },
            { name: "issuedAt", type: "uint64" },
          ],
        },
        primaryType: "Verdict",
        message: verdict,
      });

      const { request } = await this.publicClient.simulateContract({
        address: CONFIG.escrow,
        abi: this.abi,
        functionName: "submitVerdict",
        args: [taskId, result.score, verdict.nonce, issuedAt, signature],
        account: this.account,
      });

      const txHash = await this.walletClient.writeContract(request);
      return {
        status: "submitted",
        reason: "the verdict was accepted by the escrow's simulation and sent",
        txHash,
        score: result.score,
        nonce: verdict.nonce,
      };
    } catch (err) {
      return {
        status: "not_submitted",
        reason: `the verdict was not submitted: ${(err as Error).message}`,
        score: result.score,
        nonce: verdict.nonce,
      };
    }
  }
}

/**
 * Premium VerifierBot Service
 *
 * For enterprise clients who pay for guaranteed SLAs.
 * This is a SaaS layer on top of the permissionless verification.
 */
class PremiumVerifierBot extends VerifierBot {
  private premiumClients: Set<Address>;

  constructor(privateKey: Hex, premiumClients: Address[]) {
    super(privateKey);
    this.premiumClients = new Set(premiumClients);
  }

  isPremiumClient(address: Address): boolean {
    return this.premiumClients.has(address);
  }

  /**
   * Priority verification with privacy guarantees
   * Results only shared with client, not public
   */
  async priorityVerify(target: string, options: VerifyOptions = {}): Promise<EngineResult> {
    return this.verifyRepo(target, options);
  }
}

// ─── Evidence record ─────────────────────────────────────────

/**
 * The record written from a run. Everything in it comes from that run: the hash
 * of the tree, the commands and their exit codes, the output they printed, and
 * the credentials found by file and line.
 */
function buildEvidenceRecord(result: EngineResult, submitted: SubmitOutcome | null) {
  return {
    schema: "covenant.verification.v1",
    generatedAt: new Date().toISOString(),
    engine: result.engineVersion,
    deliverable: {
      repoUrl: result.repoUrl,
      commit: result.commit,
      treeSha256: result.deliverableHash,
      algorithm: "sha256(sorted path + sha256(bytes))",
    },
    score: result.score,
    band: result.band,
    verdict: result.verdict,
    evidenceHash: result.evidenceHash,
    gates: result.gates,
    signals: result.signals,
    metrics: result.metrics,
    secrets: result.secretFindings,
    commands: result.commands,
    recommendations: result.recommendations,
    ...(result.inconclusiveReason ? { inconclusiveReason: result.inconclusiveReason } : {}),
    attestation: submitted
      ? {
          status: submitted.status,
          reason: submitted.reason,
          ...(submitted.txHash ? { txHash: submitted.txHash } : {}),
          ...(submitted.nonce !== undefined ? { nonce: submitted.nonce.toString() } : {}),
        }
      : {
          status: "not_attempted",
          reason: "no task id was given, so no verdict was submitted",
        },
  };
}

// ─── Output ──────────────────────────────────────────────────

function printResult(result: EngineResult): void {
  console.log("");
  console.log(`repo        ${result.repoUrl}`);
  console.log(`commit      ${result.commit ?? "(unknown)"}`);
  console.log(`engine      ${result.engineVersion}`);
  console.log(`score       ${result.score}/100  (${result.band})  verdict: ${result.verdict}`);
  console.log(`tree sha256 ${result.deliverableHash}`);
  console.log(`evidence    ${result.evidenceHash}`);
  console.log("");
  console.log("GATES");
  for (const gate of result.gates) {
    const mark = gate.passed ? "+" : "-";
    console.log(`  ${mark} ${gate.id.padEnd(16)} ${gate.detail}`);
    if (gate.reason) console.log(`      reason: ${gate.reason}`);
  }
  console.log("");
  console.log("SIGNALS");
  for (const signal of result.signals) {
    console.log(`    ${signal.id.padEnd(16)} ${signal.points}/${signal.max}  ${signal.detail}`);
  }
  console.log("");
  console.log(`SECRETS     ${result.secretFindings.length === 0 ? "none" : ""}`);
  for (const secret of result.secretFindings) {
    console.log(`  - ${secret.file}:${secret.line} (${secret.rule}) ${secret.excerpt}`);
  }
  console.log("");
  console.log("COMMANDS");
  for (const command of result.commands) {
    console.log(`  $ ${command.command}  -> exit ${command.exitCode}${command.timedOut ? " (timed out)" : ""}`);
    const lines = command.output.split("\n").filter(Boolean);
    for (const line of lines.slice(-8)) console.log(`      ${line}`);
  }
  if (result.commands.length === 0) console.log("  (none)");
  console.log("");
  console.log(`SUMMARY ${result.summary}`);
  if (result.recommendations.length > 0) {
    console.log("NEXT");
    for (const rec of result.recommendations) console.log(`  - ${rec}`);
  }
}

// ─── CLI ─────────────────────────────────────────────────────

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? undefined : args[i + 1];
}

function has(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

async function main() {
  // The declaration the refusal depends on, said once at startup. Without this
  // line an operator cannot tell an empty key set from one that was never read,
  // and the gate would look identical in both cases.
  try {
    const raw = (process.env.VERIFIER_PRIVATE_KEY ?? "").trim();
    const signing = raw
      ? privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex).address
      : undefined;
    console.error(`[verifier-bot] Verifier key set: ${describeVerifierKeySet(verifierKeySet(signing))}`);
  } catch (err) {
    console.error(
      `[verifier-bot] Verifier key set unreadable, so no verdict will be signed: ${err instanceof Error ? err.message : err}`
    );
  }

  const [mode = "public", ...rest] = process.argv.slice(2);
  const repo = rest[0] && !rest[0].startsWith("--") && mode === "verify" ? rest[0] : flag(rest, "repo");
  const out = flag(rest, "out");
  const submitId = flag(rest, "submit");
  const attestation = flag(rest, "attestation");
  const requirements = flag(rest, "requirements");
  const depth = (flag(rest, "depth") ?? "standard") as VerifyOptions["depth"];
  const asJson = has(rest, "json");

  console.log("=".repeat(50));
  console.log("COVENANT VerifierBot");
  console.log(`Mode: ${mode.toUpperCase()}`);
  console.log("=".repeat(50));

  if (mode === "pending") {
    const bot = new VerifierBot();
    const pending = await bot.getPendingTasks();
    console.log(`${pending.length} task(s) in Submitted, newest first (escrow ${CONFIG.escrow}):`);
    for (const task of pending) {
      console.log(
        `  #${task.taskId}  worker ${task.worker}  deliverable ${task.deliverableHash}  deadline ${new Date(task.deadline * 1000).toISOString()}`
      );
    }
    return;
  }

  if (mode === "verify" || mode === "public" || mode === "premium") {
    if (!repo) {
      if (mode === "verify") {
        console.error("verify needs a path or a git URL: npx tsx scripts/verifier-bot.ts verify <path-or-url>");
        process.exitCode = 2;
        return;
      }
      const bot = new VerifierBot();
      const pending = await bot.getPendingTasks();
      console.log(`${pending.length} task(s) in Submitted. Pass --repo <path-or-url> to score one.`);
      for (const task of pending) console.log(`  #${task.taskId}  ${task.worker}  ${task.deliverableHash}`);
      return;
    }

    if (mode === "premium" && !process.env.VERIFIER_PRIVATE_KEY) {
      console.error("PREMIUM mode requires VERIFIER_PRIVATE_KEY");
      process.exitCode = 1;
      return;
    }

    const bot =
      mode === "premium"
        ? new PremiumVerifierBot(
            process.env.VERIFIER_PRIVATE_KEY as Hex,
            (process.env.PREMIUM_CLIENTS || "").split(",").filter(Boolean) as Address[]
          )
        : new VerifierBot();

    // A verdict signs the deliverable the escrow will pay for. When this run is
    // submitting for a task, the target comes from that task's attestation, not
    // from the command line: the repo URL and the commit are both resolved from
    // it, so a worker cannot attest one commit and have another one scored.
    let commit: string | undefined;
    if (submitId) {
      const task = await bot.getTask(BigInt(submitId));
      const resolved = await resolveAttested(BigInt(submitId), task.deliverableHash);
      if (resolve(repo) !== resolved.repoUrl && repo !== resolved.repoUrl) {
        console.error(
          `Refusing to score ${repo}: task #${submitId} attested ${resolved.repoUrl}. Score the attested repository or drop --submit.`
        );
        process.exitCode = 1;
        return;
      }
      commit = resolved.commit;
      console.log(`Task #${submitId} attested ${resolved.repoUrl} at ${commit}; scoring that commit.`);
    }

    console.log(`Scoring ${repo} at ${depth} depth${commit ? ` at ${commit}` : ""}...`);
    const result = await bot.verifyRepo(repo, { requirements, depth, ...(commit ? { commit } : {}) });

    if (commit && result.commit && result.commit.toLowerCase() !== commit.toLowerCase()) {
      console.error(
        `Refusing to submit: scored ${result.commit}, but task #${submitId} attested ${commit}.`
      );
      process.exitCode = 1;
      return;
    }

    let submitted: SubmitOutcome | null = null;
    if (submitId) {
      submitted = await bot.submitVerdict(BigInt(submitId), result, attestation);
    }

    if (asJson) {
      console.log(JSON.stringify(buildEvidenceRecord(result, submitted), null, 2));
    } else {
      printResult(result);
      if (submitted) {
        console.log("");
        console.log(`ATTESTATION ${submitted.status}: ${submitted.reason}`);
        if (submitted.txHash) console.log(`tx ${submitted.txHash}`);
      }
    }

    const record = buildEvidenceRecord(result, submitted);
    const outPath = out ?? join(process.cwd(), "verification-report.json");
    writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);
    if (!asJson) console.log(`\nEvidence record written to ${outPath}`);
    return;
  }

  console.error(`Unknown mode "${mode}". Use verify, pending, public or premium.`);
  process.exitCode = 2;
}

/**
 * Importable, so a test can drive the real submitVerdict against a real
 * deployment without a full repository score in front of it. The CLI still runs
 * exactly as before when the file is executed.
 */
export { VerifierBot, PremiumVerifierBot };

const invokedDirectly = (() => {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
