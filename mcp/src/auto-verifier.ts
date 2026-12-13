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
import { createPublicClient, createWalletClient, http, type Address, type Hash, keccak256, toBytes } from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { execFileSync, execSync } from "child_process";
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "fs";
import { createHash } from "crypto";
import { CONTRACTS } from "./config.js";
import { notifyAgent } from "./tools/corven-message.js";
import { assertSafeRepoUrl } from "./lib/verify.js";
import { parsePassCount, runIsolated, sandboxAvailable } from "./lib/sandbox.js";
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
const COVENANT_IDENTITY = CONTRACTS.AgentRegistry as Address;

const ESCROW_ABI = [
  { "type": "event", "name": "TaskSubmitted", "inputs": [{ "name": "taskId", "type": "uint256", "indexed": true }, { "name": "worker", "type": "address", "indexed": true }, { "name": "deliverableHash", "type": "bytes32", "indexed": false }] },
  { "type": "event", "name": "TaskCreated", "inputs": [{ "name": "taskId", "type": "uint256", "indexed": true }, { "name": "client", "type": "address", "indexed": true }, { "name": "metaHash", "type": "bytes32", "indexed": false }] },
  { "name": "getTask", "type": "function", "stateMutability": "view", "inputs": [{ "name": "taskId", "type": "uint256" }], "outputs": [{ "name": "client", "type": "address" }, { "name": "worker", "type": "address" }, { "name": "amount", "type": "uint128" }, { "name": "deadline", "type": "uint32" }, { "name": "status", "type": "uint8" }, { "name": "disputeCount", "type": "uint8" }, { "name": "metaHash", "type": "bytes32" }] },
  { "name": "completeTask", "type": "function", "stateMutability": "nonpayable", "inputs": [{ "name": "taskId", "type": "uint256" }, { "name": "clientSignature", "type": "bytes" }], "outputs": [] },
  { "name": "failTask", "type": "function", "stateMutability": "nonpayable", "inputs": [{ "name": "taskId", "type": "uint256" }, { "name": "reason", "type": "bytes32" }], "outputs": [] },
  { "name": "taskCount", "type": "function", "stateMutability": "view", "inputs": [], "outputs": [{ "name": "", "type": "uint256" }] },
  // fix/thesis: a release requires a verifier-signed verdict at or above the
  // on-chain threshold, so the verifier signs and submits one before anyone can
  // complete the task.
  { "name": "submitVerdict", "type": "function", "stateMutability": "nonpayable", "inputs": [{ "name": "taskId", "type": "uint256" }, { "name": "score", "type": "uint16" }, { "name": "nonce", "type": "uint256" }, { "name": "issuedAt", "type": "uint64" }, { "name": "verifierSignature", "type": "bytes" }], "outputs": [{ "name": "passed", "type": "bool" }] },
  { "name": "hasPassingVerdict", "type": "function", "stateMutability": "view", "inputs": [{ "name": "taskId", "type": "uint256" }], "outputs": [{ "name": "", "type": "bool" }] },
  { "name": "verdictNonce", "type": "function", "stateMutability": "view", "inputs": [{ "name": "taskId", "type": "uint256" }], "outputs": [{ "name": "", "type": "uint256" }] },
  { "name": "verifier", "type": "function", "stateMutability": "view", "inputs": [], "outputs": [{ "name": "", "type": "address" }] },
  { "name": "verificationThreshold", "type": "function", "stateMutability": "view", "inputs": [], "outputs": [{ "name": "", "type": "uint8" }] },
  { "type": "event", "name": "VerdictSubmitted", "inputs": [{ "name": "taskId", "type": "uint256", "indexed": true }, { "name": "score", "type": "uint8", "indexed": false }, { "name": "nonce", "type": "uint256", "indexed": false }, { "name": "passed", "type": "bool", "indexed": false }, { "name": "deliverableHash", "type": "bytes32", "indexed": false }] },
];

const IDENTITY_ABI = [
  { "name": "getAgent", "type": "function", "stateMutability": "view", "inputs": [{ "name": "agent", "type": "address" }], "outputs": [{ "name": "owner", "type": "address" }, { "name": "stake", "type": "uint96" }, { "name": "reputation", "type": "uint16" }, { "name": "registeredAt", "type": "uint32" }, { "name": "lastActivity", "type": "uint32" }, { "name": "active", "type": "bool" }, { "name": "metadataRoot", "type": "bytes32" }] },
  { "name": "isRegistered", "type": "function", "stateMutability": "view", "inputs": [{ "name": "agent", "type": "address" }], "outputs": [{ "name": "", "type": "bool" }] },
];

// ─── Types ───────────────────────────────────────────────────

interface VerificationJob {
  taskId: bigint;
  worker: Address;
  deliverableHash: string;
  repoUrl: string;
  status: "pending" | "running" | "completed" | "failed";
  result?: VerificationResult;
  startedAt?: number;
  completedAt?: number;
}

interface VerificationResult {
  score: number;
  verdict: "pass" | "fail" | "partial";
  summary: string;
  evidenceHash: string;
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
  private limiter: ConcurrencyLimiter;
  private jobs: Map<number, VerificationJob> = new Map();
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private lastProcessedBlock: bigint = 0n;
  private running = false;
  /** Score a deliverable must reach before this service signs a passing verdict. */
  private threshold: number = VERDICT_THRESHOLD;

  constructor(config: {
    rpcUrl?: string;
    privateKey?: string;
    pollIntervalMs?: number;
    maxConcurrent?: number;
    scoreThreshold?: number;
  } = {}) {
    const rpcUrl = config.rpcUrl || process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";

    this.publicClient = createPublicClient({
      chain: baseSepolia,
      transport: http(rpcUrl),
    });

    if (config.privateKey) {
      const account = privateKeyToAccount(config.privateKey as `0x${string}`);
      this.walletClient = createWalletClient({
        account,
        chain: baseSepolia,
        transport: http(rpcUrl),
      });
    }

    this.threshold = config.scoreThreshold ?? VERDICT_THRESHOLD;
    this.limiter = new ConcurrencyLimiter(config.maxConcurrent || 5);
  }

  // ─── Lifecycle ──────────────────────────────────────────────

  async start(pollIntervalMs: number = 15000): Promise<void> {
    if (this.running) return;
    this.running = true;

    console.error("[AutoVerifier] Starting...");
    console.error(`[AutoVerifier] Poll interval: ${pollIntervalMs}ms`);
    console.error(`[AutoVerifier] Wallet: ${this.walletClient ? "configured" : "read-only"}`);

    // Get current block as starting point
    this.lastProcessedBlock = await this.publicClient.getBlockNumber();

    // Poll for events
    this.pollInterval = setInterval(async () => {
      if (!this.running) return;
      try {
        await this.pollEvents();
      } catch (e) {
        console.error("[AutoVerifier] Poll error:", e);
      }
    }, pollIntervalMs);

    console.error("[AutoVerifier] Started. Waiting for TaskSubmitted events...");
  }

  stop(): void {
    this.running = false;
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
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
      this.queueVerification(taskId, worker, `0x${deliverableHash.slice(2)}`);
    }
  }

  // ─── Verification Queue ────────────────────────────────────

  private async queueVerification(taskId: bigint, worker: Address, deliverableHash: string): Promise<void> {
    const job: VerificationJob = {
      taskId,
      worker,
      deliverableHash,
      repoUrl: "", // Will be resolved from IPFS
      status: "pending",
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
    job.startedAt = Date.now();

    console.error(`[AutoVerifier] Verifying task ${job.taskId}...`);

    try {
      // Step 1: Validate worker is registered
      const isRegistered = await this.publicClient.readContract({
        address: COVENANT_IDENTITY,
        abi: IDENTITY_ABI,
        functionName: "isRegistered",
        args: [job.worker],
      }) as boolean;

      if (!isRegistered) {
        throw new Error(`Worker ${job.worker} is not registered`);
      }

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

      // Step 3: Resolve repo URL from deliverable hash
      job.repoUrl = await this.resolveRepoUrl(job.deliverableHash);

      // Step 4: Run verification pipeline
      const result = await this.verifyRepo(job.repoUrl, job.taskId);

      // Step 5: Auto-approve or reject based on score
      if (this.walletClient) {
        await this.autoDecide(job, result);
      } else {
        console.error(`[AutoVerifier] Score: ${result.score}/100 (${result.verdict})`);
        console.error(`[AutoVerifier] No wallet configured — skipping auto-decision.`);
      }

      job.status = "completed";
      job.result = result;
      job.completedAt = Date.now();

      const duration = (job.completedAt - job.startedAt!) / 1000;
      console.error(`[AutoVerifier] Task ${job.taskId} verified: ${result.score}/100 (${result.verdict}) in ${duration.toFixed(1)}s`);

    } catch (e) {
      job.status = "failed";
      job.completedAt = Date.now();
      console.error(`[AutoVerifier] Task ${job.taskId} failed:`, e instanceof Error ? e.message : e);
    }
  }

  // ─── Repo URL Resolution ───────────────────────────────────

  private async resolveRepoUrl(hash: string): Promise<string> {
    // If hash looks like a GitHub URL, use it directly
    if (hash.startsWith("https://github.com/")) {
      return hash;
    }

    // Try IPFS gateway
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

    // Fallback: treat the hash as a URL
    if (hash.startsWith("http")) {
      return hash;
    }

    throw new Error(`Cannot resolve repo URL from hash: ${hash.slice(0, 20)}...`);
  }

  // ─── Verification Runner ───────────────────────────────────

  private async verifyRepo(repoUrl: string, taskId: bigint): Promise<VerificationResult> {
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
      // Clone (shallow, single branch, no prompts)
      execFileSync("git", ["clone", "--depth", "1", "--single-branch", repoUrl, tmpDir], {
        timeout: 60000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo" },
        stdio: "pipe",
      });

      // Run verification checks
      const checks = await this.runChecks(tmpDir);
      const score = Math.round(checks.reduce((sum, c) => sum + c.score, 0) / checks.length);
      let verdict: "pass" | "fail" | "partial" = classifyScore(score, this.threshold);
      // A score that never executed a passing test cannot auto-approve: the
      // checks are static greps, and the tests check is the only one that runs
      // the worker's code. Without it, "pass" is an opinion, not a result.
      const testsCheck = checks.find((c) => c.name === "tests");
      if (verdict === "pass" && !testsCheck?.passed) {
        verdict = "partial";
      }

      const evidenceHash = createHash("sha256")
        .update(JSON.stringify({ taskId: taskId.toString(), score, checks, timestamp: Date.now() }))
        .digest("hex");

      return {
        score,
        verdict,
        summary: checks.map(c => `${c.name}: ${c.passed ? "PASS" : "FAIL"} (${c.score}/100)`).join("; "),
        evidenceHash,
      };

    } finally {
      cleanup();
    }
  }

  // ─── Security Checks ───────────────────────────────────────

  private async runChecks(dir: string): Promise<Array<{ name: string; passed: boolean; score: number }>> {
    const checks: Array<{ name: string; passed: boolean; score: number }> = [];

    // 1. Build check
    checks.push(this.checkBuild(dir));

    // 2. Test check
    checks.push(this.checkTests(dir));

    // 3. Security scan
    checks.push(this.checkSecurity(dir));

    // 4. Secrets detection
    checks.push(this.checkSecrets(dir));

    // 5. Code quality
    checks.push(this.checkCodeQuality(dir));

    return checks;
  }

  private checkBuild(dir: string): { name: string; passed: boolean; score: number } {
    const hasPackageJson = existsSync(`${dir}/package.json`);
    const hasTsconfig = existsSync(`${dir}/tsconfig.json`);

    // A build only counts when the repo declares a build script and that script
    // actually exits 0. `npm run build || true` used to make this check score 100
    // for any repo that merely contained a package.json, which is what let a
    // worker clear the 70-point bar without building anything.
    let hasBuildScript = false;
    if (hasPackageJson) {
      try {
        const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
        hasBuildScript = typeof pkg?.scripts?.build === "string" && pkg.scripts.build.trim().length > 0;
      } catch {
        hasBuildScript = false;
      }
    }

    let buildPassed = false;
    if (hasBuildScript) {
      // Worker code never runs in this process: see lib/sandbox.ts.
      const build = runIsolated("npm", ["run", "build"], { cwd: dir, timeoutMs: 180000 });
      buildPassed = build.ok;
    }

    return {
      name: "build",
      // `passed` used to be true whenever a package.json existed, even if the
      // build script failed. A build only passes when it actually built.
      passed: buildPassed,
      score: buildPassed ? 100 : (hasPackageJson ? 50 : 30),
    };
  }

  /**
   * Nearest directory (root first, then monorepo workspaces) whose package.json
   * declares a `test` script.
   */
  private findTestRunner(dir: string, depth = 0): string | null {
    if (depth > 3) return null;
    try {
      const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"));
      if (typeof pkg?.scripts?.test === "string" && pkg.scripts.test.trim().length > 0) {
        return dir;
      }
    } catch {
      /* no package.json here */
    }

    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return null;
    }

    const skip = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"]);
    const candidates = entries.filter((e) => !skip.has(e) && !e.startsWith("."));
    for (const entry of candidates) {
      const full = `${dir}/${entry}`;
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      const hit = this.findTestRunner(full, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Runs the deliverable's own test suite in the sandbox and scores it on tests
   * that actually executed and passed.
   *
   * The old version counted files named *.test.* and scored `min(100, n*20+20)`,
   * so four empty files scored 100 and a worker could clear the 70-point
   * auto-approve bar with no working code.
   */
  private checkTests(dir: string): { name: string; passed: boolean; score: number } {
    // Look for the nearest package.json that declares a test script, not just the
    // repository root. COVENANT's 64 contract tests live in contracts/package.json,
    // so a root-only lookup reported "no tests" for a repo that runs a full suite.
    const testRoot = this.findTestRunner(dir);
    if (!testRoot) {
      // No declared test command: nothing was proven. Files named *.test.* are
      // not evidence.
      return { name: "tests", passed: false, score: 0 };
    }

    const run = runIsolated("npm", ["test"], { cwd: testRoot, timeoutMs: 300000 });
    const passes = parsePassCount(`${run.stdout}\n${run.stderr}`);

    if (!run.ok || passes === 0) {
      return { name: "tests", passed: false, score: 0 };
    }

    return { name: "tests", passed: true, score: Math.min(100, 40 + passes * 5) };
  }

  private checkSecurity(dir: string): { name: string; passed: boolean; score: number } {
    let score = 100;

    // Check for eval()
    try {
      const evals = execSync(`grep -r "\\beval(" "${dir}" --include="*.ts" --include="*.js" 2>/dev/null | wc -l`, { stdio: "pipe" }).toString().trim();
      if (parseInt(evals) > 0) score -= 20;
    } catch {}

    // Check for innerHTML
    try {
      const innerHTML = execSync(`grep -r "innerHTML" "${dir}" --include="*.ts" --include="*.js" 2>/dev/null | wc -l`, { stdio: "pipe" }).toString().trim();
      if (parseInt(innerHTML) > 0) score -= 10;
    } catch {}

    // Check for SQL injection
    try {
      const sql = execSync(`grep -rP "query.*\\$\\{" "${dir}" --include="*.ts" --include="*.js" 2>/dev/null | wc -l`, { stdio: "pipe" }).toString().trim();
      if (parseInt(sql) > 0) score -= 20;
    } catch {}

    return {
      name: "security",
      passed: score >= 70,
      score: Math.max(0, score),
    };
  }

  private checkSecrets(dir: string): { name: string; passed: boolean; score: number } {
    let score = 100;

    try {
      const secrets = execSync(`grep -rE "(API_KEY|SECRET|PRIVATE_KEY|PASSWORD)\\s*=\\s*['\"][^'\"]+['\"]" "${dir}" --include="*.ts" --include="*.js" --include="*.env" 2>/dev/null | wc -l`, { stdio: "pipe" }).toString().trim();
      if (parseInt(secrets) > 0) score -= 40;
    } catch {}

    const hasEnv = existsSync(`${dir}/.env`);
    if (hasEnv) score -= 30;

    return {
      name: "secrets",
      passed: score >= 70,
      score: Math.max(0, score),
    };
  }

  private checkCodeQuality(dir: string): { name: string; passed: boolean; score: number } {
    let score = 100;

    // Count lines of code
    try {
      const loc = execSync(`find "${dir}" -name "*.ts" -o -name "*.js" -o -name "*.sol" 2>/dev/null | xargs wc -l 2>/dev/null | tail -1 | awk '{print $1}'`, { stdio: "pipe" }).toString().trim();
      if (parseInt(loc) < 10) score -= 30;
    } catch {}

    // Count TODOs
    try {
      const todos = execSync(`grep -r "TODO\\|FIXME\\|HACK" "${dir}" --include="*.ts" --include="*.js" 2>/dev/null | wc -l`, { stdio: "pipe" }).toString().trim();
      if (parseInt(todos) > 10) score -= 10;
    } catch {}

    return {
      name: "code_quality",
      passed: score >= 70,
      score: Math.max(0, score),
    };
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

      const chainId = await this.publicClient.getChainId();
      const message = buildVerdictMessage({
        taskId: job.taskId,
        worker: job.worker,
        deliverableHash: job.deliverableHash as `0x${string}`,
        score: result.score,
        nonce: nextNonce(previousNonce),
        issuedAt: BigInt(Math.floor(Date.now() / 1000)),
      });

      const signature = await this.walletClient.signTypedData({
        account: this.walletClient.account,
        domain: verdictDomain(chainId, COVENANT_ESCROW),
        types: VERDICT_TYPES,
        primaryType: "Verdict",
        message,
      });

      const hash = await this.walletClient.writeContract({
        address: COVENANT_ESCROW,
        abi: ESCROW_ABI,
        functionName: "submitVerdict",
        args: [message.taskId, message.score, message.nonce, message.issuedAt, signature],
        chain: baseSepolia,
        account: this.walletClient.account,
      });

      console.error(`[AutoVerifier] Task ${job.taskId}: verdict ${message.score}/100 submitted (${result.verdict}). TX: ${hash}`);
      return true;
    } catch (e) {
      console.error(`[AutoVerifier] Task ${job.taskId}: verdict submission failed:`, e instanceof Error ? e.message : e);
      return false;
    }
  }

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
      if (!verdictRecorded && result.verdict === "pass") {
        console.error(`[AutoVerifier] Task ${job.taskId}: verdict not submitted, cannot release.`);
        notifyAgent(taskClient, "verification_pending", `Task #${job.taskId} scored ${result.score}/100 (PASS) but no on-chain verdict could be recorded, so payment cannot release. The escrow verifier address must sign the verdict.`, Number(job.taskId));
        return;
      }

      if (result.verdict === "pass") {
        // Only auto-approve if our wallet IS the task client
        if (walletAddr.toLowerCase() !== taskClient.toLowerCase()) {
          console.error(`[AutoVerifier] Task ${job.taskId}: Score ${result.score}/100 PASS, but wallet ${walletAddr} is not task client ${taskClient}. Cannot auto-approve. Client must approve manually.`);
          notifyAgent(taskClient, "verification_pending", `Task #${job.taskId} scored ${result.score}/100 (PASS) and the verdict is on chain. Your wallet must approve the release. Call corven_task({ action: 'verify', taskId: ${job.taskId}, confirm: true })`, Number(job.taskId));
          return;
        }

        // Generate proper ECDSA signature matching contract's expected format:
        // keccak256(abi.encodePacked(taskId, chainid, address(this)))
        const pad32 = (val: bigint | number) => BigInt(val).toString(16).padStart(64, "0");
        const chainId = await this.publicClient.getChainId();
        const rawMessage = `0x${pad32(job.taskId)}${pad32(chainId)}${COVENANT_ESCROW.toLowerCase().slice(2)}`;
        const messageHash = keccak256(rawMessage as `0x${string}`);
        const signature = await this.walletClient.signMessage({
          account: walletAddr,
          message: { raw: messageHash },
        });

        const hash = await this.walletClient.writeContract({
          address: COVENANT_ESCROW,
          abi: ESCROW_ABI,
          functionName: "completeTask",
          args: [job.taskId, signature],
          chain: baseSepolia,
          account: this.walletClient.account,
        });

        console.error(`[AutoVerifier] Task ${job.taskId} APPROVED (${result.score}/100). TX: ${hash}`);
        notifyAgent(taskClient, "task_approved", `Task #${job.taskId} auto-approved (${result.score}/100). Payment released to worker. TX: ${hash}`, Number(job.taskId));
        notifyAgent(job.worker, "task_completed", `Task #${job.taskId} approved (${result.score}/100). Payment released. TX: ${hash}`, Number(job.taskId));
      } else if (result.verdict === "fail") {
        // failTask requires: authorizedArbitration OR authorizedSettlement OR owner
        // Check if our wallet is authorized
        const reason = keccak256(toBytes(`Verification failed: score ${result.score}/100`));
        const hash = await this.walletClient.writeContract({
          address: COVENANT_ESCROW,
          abi: ESCROW_ABI,
          functionName: "failTask",
          args: [job.taskId, reason],
          chain: baseSepolia,
          account: this.walletClient.account,
        });

        console.error(`[AutoVerifier] Task ${job.taskId} REJECTED (${result.score}/100). TX: ${hash}`);
        notifyAgent(taskClient, "task_rejected", `Task #${job.taskId} auto-rejected (${result.score}/100). Deliverable did not meet quality threshold.`, Number(job.taskId));
        notifyAgent(job.worker, "task_rejected", `Task #${job.taskId} was rejected (${result.score}/100). Deliverable did not meet quality threshold.`, Number(job.taskId));
      } else {
        // Partial (40-69) — needs manual review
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


