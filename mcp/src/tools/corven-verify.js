/**
 * corven_verify — Deep verification with on-chain attestation
 */
import { z } from "zod";
import { keccak256, toBytes } from "viem";
import { loadAbi, CONTRACTS } from "../config.js";
import { readContract } from "../handlers/wallet.js";
import { formatReadResult, formatError } from "../handlers/transactions.js";
import { formatStructuredError } from "../lib/formatResponse.js";
import { loadStore } from "../lib/store.js";
const IDENTITY_ABI = loadAbi("AgentRegistry");
const schema = z.object({
    action: z.enum(["deep", "capability", "reputation", "result", "pending", "status"]),
    repoUrl: z.string().optional(),
    requirements: z.string().optional(),
    depth: z.enum(["quick", "standard", "deep"]).optional().default("standard"),
    agentAddress: z.string().optional(),
    capabilityHash: z.string().optional(),
    threshold: z.number().optional().describe("Minimum reputation for the reputation action (default 0)"),
});
export function registerVerifyTools(server) {
    server.registerTool("corven_verify", {
        title: "Deep Verification",
        description: "Automatic verification of worker deliverables on COVENANT — deep analysis, scoring, and attestation.\n\n" +
            "ACTIONS:\n" +
            "  deep — Run full verification: clone repo + static analysis + score\n" +
            "  pending — Check what tasks need verification (Submitted status)\n" +
            "  status — Show auto-verifier system status\n" +
            "  capability — Verify agent has specific capability\n" +
            "  reputation — Verify agent reputation meets threshold\n" +
            "  result — Get verification result by evidence hash\n\n" +
            "EXPERIMENTAL: the verifier is experimental and is being hardened. Treat its score as one input, not a decision. Do not let a verdict be the only thing gating a payment: read the deliverable yourself before you release or reject money.\n\n" +
            "HOW IT WORKS (the background step is opt-in with --auto-verify; off by default):\n" +
            "1. Worker submits deliverable → TaskSubmitted event fires\n" +
            "2. Auto-verifier detects event → clones repo → runs checks → scores (0-100)\n" +
            "3. Score >= 70: a verifier-signed verdict is recorded (only with --auto-verify, and only when the verifier wallet is the escrow's verifier and the task's client). A recorded verdict lets the client release; it does not move money on its own.\n" +
            "4. Score < 40: a failing verdict is recorded; the worker can dispute\n" +
            "5. Score 40-69: Flagged for your review — read the repo and decide\n\n" +
            "FOR BORDERLINE CASES (40-69):\n" +
            "Clone the repo yourself, read the code, compare against task requirements.\n" +
            "Then call corven_task({ action: 'verify', taskId: X, success: true/false }).\n\n" +
            "WHEN TO USE: Automatically or manually verify that worker deliverables meet task requirements.\n\n" +
            "NEXT STEP: Check agent reputation with corven_agent({ action: 'get' })\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: schema.shape,
    }, async (args) => {
        try {
            const { action, repoUrl, requirements, depth, agentAddress, capabilityHash } = args;
            if (action === "deep") {
                if (!repoUrl)
                    return formatError(new Error("repoUrl is required for deep verification"));
                // Run the 3-stage verification pipeline
                const { verifyProject } = await import("../lib/verify.js");
                const result = await verifyProject(repoUrl, requirements || "No specific requirements", depth);
                const passed = result.checks.filter((c) => c.passed);
                const failed = result.checks.filter((c) => !c.passed);
                return formatReadResult({
                    score: result.score,
                    verdict: result.verdict,
                    checks_passed: passed.length,
                    checks_failed: failed.length,
                    failed_checks: failed.map((c) => ({ name: c.name, details: c.details })),
                    summary: result.summary,
                    recommendations: result.recommendations,
                    next_steps: result.verdict === "pass"
                        ? "Verification PASSED. Call corven_task({ action: 'verify', taskId: X, success: true }) to approve."
                        : result.verdict === "partial"
                            ? "Verification PARTIAL. Review the report and decide manually."
                            : "Verification FAILED. Consider requesting a revision via corven_revision().",
                }, `Verification: ${result.score}/100 (${result.verdict.toUpperCase()})`);
            }
            if (action === "capability") {
                if (!agentAddress || !capabilityHash) {
                    return formatStructuredError("capability needs agentAddress and capabilityHash.", "Both identify the grant being checked: which agent, and which capability.", "Pass agentAddress as a 0x address and capabilityHash as either a capability name or a bytes32 hash.", false);
                }
                // Read the grant the identity actually stores. This used to answer
                // verified: true for any hash at all, including one never granted,
                // which is a false statement about money-moving permission.
                const capHash = capabilityHash.startsWith("0x")
                    ? capabilityHash
                    : keccak256(toBytes(capabilityHash));
                const cap = (await readContract(CONTRACTS.AgentRegistry, IDENTITY_ABI, "getCapability", [agentAddress, capHash]));
                const storedHash = cap?.capabilityHash ?? "0x" + "0".repeat(64);
                const granted = storedHash !== "0x" + "0".repeat(64);
                const expiry = Number(cap?.expiry ?? 0);
                const valueLimit = (cap?.valueLimit ?? 0n);
                const revoked = Boolean(cap?.revoked);
                const now = Math.floor(Date.now() / 1000);
                const expired = granted && expiry > 0 && expiry <= now;
                const verified = granted && !revoked && !expired;
                return formatReadResult({
                    agent: agentAddress,
                    capability: capabilityHash,
                    capabilityHash: capHash,
                    granted,
                    revoked,
                    expired,
                    expiry: expiry > 0 ? new Date(expiry * 1000).toISOString() : null,
                    valueLimitWei: valueLimit.toString(),
                    verified,
                    basis: granted
                        ? "Read from CovenantIdentity.getCapability for this agent and hash."
                        : "CovenantIdentity.getCapability holds no record for this agent and hash, so the capability was never granted.",
                }, `Capability ${verified ? "VERIFIED" : "NOT VERIFIED"}`);
            }
            if (action === "reputation") {
                if (!agentAddress) {
                    return formatStructuredError("reputation needs agentAddress.", "The score belongs to one agent address.", "Pass agentAddress as a 0x address.", false);
                }
                const score = Number(await readContract(CONTRACTS.AgentRegistry, IDENTITY_ABI, "reputationOf", [agentAddress]));
                const threshold = args.threshold ?? 0;
                return formatReadResult({
                    agent: agentAddress,
                    reputation: score,
                    threshold,
                    meetsThreshold: score >= threshold,
                    basis: "Read from CovenantIdentity.reputationOf. This is the on-chain score, not a zero-knowledge proof of it.",
                }, `Reputation ${score}${threshold ? ` (threshold ${threshold})` : ""}`);
            }
            if (action === "result") {
                return formatReadResult({
                    note: "Use corven_attest({ action: 'get', attestationId: X }) to retrieve verification results.",
                }, "Verification Result");
            }
            if (action === "pending") {
                return formatReadResult({
                    note: "Check corven_task({ action: 'list' }) for tasks in 'Submitted' status. These need verification. For each, call corven_verify({ action: 'deep', repoUrl: '...' }) to run the full verification pipeline.",
                    workflow: "1. corven_task list → find Submitted tasks  2. For each: corven_verify deep  3. If score >= 70: read the deliverable, then corven_task verify success=true  4. If score < 40: corven_task verify success=false  5. If 40-69: review manually. The verifier is experimental and being hardened: its score is one input, not the only thing that should gate a payment.",
                }, "Pending Verifications");
            }
            if (action === "status") {
                // The verifier publishes its job table, so an operator can see why a
                // task was not scored without reading the server's stderr.
                const table = loadStore("verifier_jobs", { jobs: [] });
                return formatReadResult({
                    jobs: Array.isArray(table.jobs) ? table.jobs : [],
                    jobsUpdatedAt: table.updatedAt ? new Date(table.updatedAt).toISOString() : undefined,
                    autoVerifier: "Off by default. Start the server with --auto-verify to run it; it polls every 15 seconds for TaskSubmitted events.",
                    autoApprove: "Only with --auto-verify, and only when the verifier wallet is the escrow's verifier and the task's client: a passing verdict is signed and submitted, which lets the client release. Otherwise the client is told to approve.",
                    autoReject: "Only with --auto-verify: a failing verdict is recorded; it does not move money.",
                    manualReview: "Tasks scoring 40-69 are flagged for the client to review.",
                    howItWorks: "Worker submits → event detected → static analysis → score → verdict signed by the escrow verifier → client releases.",
                    note: "Nothing in this server moves escrow on a score alone, and nothing moves it at all unless --auto-verify was passed. The verifier is experimental and is being hardened: its verdict should not be the only thing gating a payment.",
                    retries: "A failure a worker can fix (unregistered worker, submission not yet visible, no URL recorded yet) is retried twice, 15s and 45s later; the reason stays on the job. A deliverable that cannot be scored is not retried.",
                }, "Verification System Status");
            }
            return formatError(new Error("Unknown action"));
        }
        catch (e) {
            return formatError(e instanceof Error ? e : new Error(String(e)));
        }
    });
}
