/**
 * Dual-mode wallet handler for COVENANT MCP Server.
 *
 * autonomous:  Server holds private key, signs + sends txs immediately.
 * prepare-only: Returns unsigned calldata for external signing.
 *
 * Security features:
 * - Gas limit caps to prevent DoS
 * - Nonce + expiry for replay protection
 * - Permission pre-checks for sensitive operations
 */
import { encodeFunctionData, formatEther, parseEther, } from "viem";
import { getWalletClient, getPublicClient, getAccount, WALLET_MODE, CHAIN, getExplorerTxUrl, CONTRACTS, loadAbi, } from "../config.js";
import { rpcCache } from "../lib/cache.js";
// Maximum gas limit to prevent DoS via expensive calls
const GAS_LIMIT_MAX = 10000000n; // 10M gas
// Gap 3: Session spending cap
let totalSessionSpent = 0n;
const MAX_SPENDING = parseEther(process.env.SPENDING_LIMIT || "0.1");
// Gap 6: Write rate limiter
let lastWriteTimestamp = 0;
// ============================================================
// Cache invalidation for write operations
// ============================================================
function invalidateCacheForWrite(contractAddress, functionName, args) {
    const addr = contractAddress.toLowerCase();
    // TaskEscrow writes
    if (addr === CONTRACTS.TaskEscrow?.toLowerCase()) {
        if (functionName === "createTask" || functionName === "createTaskWithPriority" || functionName === "createMilestoneTask") {
            rpcCache.invalidate("taskCount");
            rpcCache.invalidate("clientTasks");
            rpcCache.invalidate("workerTasks");
            rpcCache.invalidate("stats");
        }
        else if (functionName === "verifyTask" || functionName === "submitWork") {
            const taskId = args[0];
            if (typeof taskId === "bigint" || typeof taskId === "number") {
                rpcCache.invalidateTask(Number(taskId));
            }
        }
    }
    // AgentRegistry writes
    if (addr === CONTRACTS.AgentRegistry?.toLowerCase()) {
        rpcCache.invalidate("agentCount");
        rpcCache.invalidate("leaderboard");
        rpcCache.invalidate("stats");
        if (args[0] && typeof args[0] === "string") {
            rpcCache.invalidateAgent(args[0]);
        }
    }
    // OpenTaskMarket writes
    if (addr === CONTRACTS.OpenTaskMarket?.toLowerCase()) {
        rpcCache.invalidate("taskCount");
        rpcCache.invalidate("stats");
    }
    // Collective writes
    if (addr === CONTRACTS.AgentCollective?.toLowerCase()) {
        rpcCache.invalidate("collective");
    }
    // Batch writes
    if (addr === CONTRACTS.ParallelTaskBatch?.toLowerCase()) {
        rpcCache.invalidate("batch");
        rpcCache.invalidate("taskCount");
    }
}
// ============================================================
// Permission Pre-Checks
// ============================================================
/**
 * Checks if the current account has permission to execute a function.
 * Returns early error message if not allowed, preventing wasted gas.
 */
export async function checkPermission(contractName, functionName, args) {
    const account = getAccount();
    if (!account) {
        return { allowed: false, reason: "No account configured" };
    }
    const accountAddress = account.address;
    // TaskEscrow: verifyTask - only task client
    if (contractName === "TaskEscrow" && functionName === "verifyTask") {
        const taskId = args[0];
        try {
            const task = await readContract(CONTRACTS.TaskEscrow, loadAbi("TaskEscrow"), "getTask", [taskId]);
            if (task.client !== accountAddress) {
                return { allowed: false, reason: "Only task client can verify" };
            }
        }
        catch {
            return { allowed: false, reason: "Task not found" };
        }
    }
    // TaskEscrow: disputeTask - only task client or worker
    if (contractName === "TaskEscrow" && functionName === "disputeTask") {
        const taskId = args[0];
        try {
            const task = await readContract(CONTRACTS.TaskEscrow, loadAbi("TaskEscrow"), "getTask", [taskId]);
            if (task.client !== accountAddress && task.worker !== accountAddress) {
                return { allowed: false, reason: "Only task client or worker can dispute" };
            }
        }
        catch {
            return { allowed: false, reason: "Task not found" };
        }
    }
    // OpenTaskMarket: selectWorker - only task client
    if (contractName === "OpenTaskMarket" && functionName === "selectWorker") {
        const taskId = args[0];
        try {
            const task = await readContract(CONTRACTS.OpenTaskMarket, loadAbi("OpenTaskMarket"), "getTask", [taskId]);
            if (task.client !== accountAddress) {
                return { allowed: false, reason: "Only task client can select worker" };
            }
        }
        catch {
            return { allowed: false, reason: "Task not found" };
        }
    }
    // OpenTaskMarket: makeCounterOffer - only task client
    if (contractName === "OpenTaskMarket" && functionName === "makeCounterOffer") {
        const taskId = args[0];
        try {
            const task = await readContract(CONTRACTS.OpenTaskMarket, loadAbi("OpenTaskMarket"), "getTask", [taskId]);
            if (task.client !== accountAddress) {
                return { allowed: false, reason: "Only task client can make counter offers" };
            }
        }
        catch {
            return { allowed: false, reason: "Task not found" };
        }
    }
    // OpenTaskMarket: cancelTask - only task client
    if (contractName === "OpenTaskMarket" && functionName === "cancelTask") {
        const taskId = args[0];
        try {
            const task = await readContract(CONTRACTS.OpenTaskMarket, loadAbi("OpenTaskMarket"), "getTask", [taskId]);
            if (task.client !== accountAddress) {
                return { allowed: false, reason: "Only task client can cancel" };
            }
        }
        catch {
            return { allowed: false, reason: "Task not found" };
        }
    }
    // DisputeArbitration: castVote - only selected jurors
    if (contractName === "DisputeArbitration" && functionName === "castVote") {
        const disputeId = args[0];
        try {
            const dispute = await readContract(CONTRACTS.DisputeArbitration, loadAbi("DisputeArbitration"), "getDispute", [disputeId]);
            const jurors = dispute.jurors;
            if (!jurors.includes(accountAddress)) {
                return { allowed: false, reason: "Only selected jurors can vote" };
            }
        }
        catch {
            return { allowed: false, reason: "Dispute not found" };
        }
    }
    return { allowed: true };
}
// ============================================================
// Core execute-or-prepare function
// ============================================================
export async function executeOrPrepare(contractAddress, abi, functionName, args, value, contractName) {
    // Permission check for sensitive operations
    if (contractName) {
        const permission = await checkPermission(contractName, functionName, args);
        if (!permission.allowed) {
            return {
                status: "error",
                error: permission.reason || "Permission denied",
            };
        }
    }
    if (WALLET_MODE === "prepare-only") {
        return prepareTx(contractAddress, abi, functionName, args, value);
    }
    // Gap 6: Rate limiter. The message stands alone: it used to be followed by
    // "check your wallet balance", which named a cause that was never the issue.
    const sinceLastWrite = Date.now() - lastWriteTimestamp;
    if (sinceLastWrite < 5000) {
        const waitMs = 5000 - sinceLastWrite;
        return {
            status: "error",
            error: `Write rate limit: this server sends at most one transaction every 5 seconds. ` +
                `Wait ${Math.ceil(waitMs / 1000)}s and call again. Nothing was sent.`,
            reason: "write-rate-limited",
        };
    }
    // Gap 5: Chain validation
    // A hardcoded 84532 rejected every local node and fork even when the
    // addresses were right. What actually matters is that the target address
    // holds a contract on the chain the RPC serves, so check that instead.
    const publicClient = getPublicClient();
    const chainId = await publicClient.getChainId();
    try {
        const code = await publicClient.getBytecode({ address: contractAddress });
        if (!code || code === "0x") {
            return {
                status: "error",
                error: `No contract deployed at ${contractAddress} on chain ${chainId}. ` +
                    `Set the COVENANT_*_ADDRESS variables for this network, or point ` +
                    `BASE_SEPOLIA_RPC_URL at the right chain.`,
            };
        }
    }
    catch (e) {
        return {
            status: "error",
            error: `Could not read chain ${chainId} at ${contractAddress}: ${e instanceof Error ? e.message : String(e)}`,
        };
    }
    // Gap 3: Spending cap
    const txValue = value || 0n;
    if (totalSessionSpent + txValue > MAX_SPENDING) {
        return {
            status: "error",
            error: `Session spending limit reached (${formatEther(MAX_SPENDING)} ETH max). Restart server to reset.`,
        };
    }
    // Gap 1: Balance check
    const account = getAccount();
    if (account) {
        const balance = await publicClient.getBalance({ address: account.address });
        const required = txValue + parseEther("0.001");
        if (balance < required) {
            return {
                status: "error",
                error: `Insufficient balance. Have ${formatEther(balance)} ETH, need ${formatEther(required)} ETH (including 0.001 buffer).`,
            };
        }
    }
    return executeTx(contractAddress, abi, functionName, args, value);
}
// ============================================================
// Autonomous mode: sign + send immediately
// ============================================================
async function executeTx(contractAddress, abi, functionName, args, value) {
    const wallet = getWalletClient();
    const publicClient = getPublicClient();
    const account = getAccount();
    if (!wallet || !account) {
        return {
            status: "error",
            error: "No private key configured. Check server configuration.",
        };
    }
    try {
        // Gap 2: Gas estimation with 20% buffer.
        //
        // estimateGas takes a transaction request, not a contract-call object: it
        // reads `to` and `data` and ignores `address`/`abi`/`functionName`. Passing
        // the call object (as this did) sent an empty request, which the node
        // rejects with "contract creation without any data provided" — the wall
        // that stopped every write through this path before it ever encoded an
        // argument. Encode the calldata once and hand estimateGas the same bytes
        // the transaction will carry.
        const data = encodeFunctionData({ abi, functionName, args: args });
        const estimatedGas = await publicClient.estimateGas({
            to: contractAddress,
            data,
            account,
            value,
        });
        const gasWithBuffer = (estimatedGas * 120n) / 100n;
        const gasPrice = await publicClient.getGasPrice();
        const estimatedGasCost = gasWithBuffer * gasPrice;
        console.error(`[TX] Estimated gas: ${gasWithBuffer} (${formatEther(estimatedGasCost)} ETH)`);
        // Estimate gas with capped limit
        const { request } = await publicClient.simulateContract({
            address: contractAddress,
            abi,
            functionName,
            args: args,
            account,
            value,
            gas: gasWithBuffer < GAS_LIMIT_MAX ? gasWithBuffer : GAS_LIMIT_MAX,
        });
        // Send transaction
        const hash = await wallet.writeContract(request);
        console.error(`[TX] Sent: ${hash}`);
        console.error(`[TX] Explorer: ${getExplorerTxUrl(hash)}`);
        // Wait for confirmation
        const receipt = await publicClient.waitForTransactionReceipt({
            hash,
            timeout: 60_000,
        });
        console.error(`[TX] Confirmed in block ${receipt.blockNumber} — gas: ${receipt.gasUsed} — status: ${receipt.status}`);
        // A receipt with status "reverted" is a failed transaction that still cost
        // gas. waitForTransactionReceipt resolves for both, so the status decides
        // whether this call did anything.
        if (receipt.status !== "success") {
            return {
                status: "error",
                error: `The transaction was mined but reverted (tx ${hash}, block ${receipt.blockNumber}). ` +
                    `Nothing was changed on chain.`,
                reason: `receipt status: ${receipt.status}`,
            };
        }
        // Invalidate relevant caches after successful write
        invalidateCacheForWrite(contractAddress, functionName, args);
        // Gap 3: Update session spending
        totalSessionSpent += value || 0n;
        // Gap 6: Update rate limiter
        lastWriteTimestamp = Date.now();
        return {
            status: "success",
            txHash: hash,
            blockNumber: receipt.blockNumber,
            gasUsed: receipt.gasUsed,
        };
    }
    catch (error) {
        return parseViemError(error);
    }
}
// ============================================================
// Prepare-only mode: return unsigned calldata
// ============================================================
async function prepareTx(contractAddress, abi, functionName, args, value) {
    const publicClient = getPublicClient();
    const account = getAccount();
    const data = encodeFunctionData({
        abi,
        functionName,
        args: args,
    });
    // Include nonce and expiry for replay protection
    let nonce = 0;
    if (account) {
        nonce = await publicClient.getTransactionCount({ address: account.address });
    }
    const expiresAt = Math.floor(Date.now() / 1000) + 3600; // 1 hour expiry
    return {
        status: "prepared",
        to: contractAddress,
        data,
        value: value || 0n,
        chainId: CHAIN.id,
        nonce,
        expiresAt,
    };
}
// ============================================================
// Error parsing
// ============================================================
function parseViemError(error) {
    const msg = error?.message || String(error);
    // A revert is the contract refusing the call, not a gas problem and not an
    // unreachable node. viem's typed errors carry the reason, so read that first.
    // Extract revert reason. viem phrases a custom error as
    // "reverted with custom error 'CallFailed()'"; the name is the reason, the
    // surrounding words are noise.
    const custom = msg.match(/custom error '([^']+)'/);
    if (custom) {
        return {
            status: "error",
            error: `The contract rejected this call: ${custom[1]}`,
            reason: msg.split("\n")[0],
        };
    }
    const revertMatch = msg.match(/revert(?:ed| reason)?\s*:?\s*"?([^"\n]+)"?/i);
    if (revertMatch) {
        const reason = revertMatch[1].replace(/^with (custom )?error\s*/i, "").trim();
        return {
            status: "error",
            error: `The contract rejected this call: ${reason}`,
            reason: msg.split("\n")[0],
        };
    }
    // Gas estimation failure. Only when the failure really is about gas: the
    // old substring test caught every message that mentioned gas anywhere.
    if (/gas (estimation|limit|required|price)|exceeds (block )?gas|intrinsic gas/i.test(msg)) {
        return {
            status: "error",
            error: "Gas estimation failed. Check contract conditions (insufficient funds, wrong arguments, or state issue).",
            reason: msg.slice(0, 200),
        };
    }
    // Insufficient funds
    if (msg.includes("insufficient funds")) {
        return {
            status: "error",
            error: "Insufficient funds for transaction.",
            reason: msg.split("\n")[0],
        };
    }
    // Contract not deployed
    if (msg.includes("contract") && msg.includes("not deployed")) {
        return {
            status: "error",
            error: "Contract not deployed at this address on the current network.",
            reason: msg.split("\n")[0],
        };
    }
    return {
        status: "error",
        error: msg.split("\n")[0].slice(0, 500),
        reason: msg.split("\n")[0],
    };
}
// ============================================================
// Read-only calls (no wallet needed) - with caching
// ============================================================
// Category mapping for cache TTLs
function getCacheCategory(functionName) {
    if (functionName.startsWith("getAgent") || functionName === "getAgent" || functionName === "findAgents")
        return "agent";
    if (functionName.startsWith("getTask") || functionName === "getTask")
        return "task";
    if (functionName.includes("Count") || functionName.includes("counter"))
        return "taskCount";
    if (functionName.startsWith("getCollective"))
        return "collective";
    if (functionName.includes("Insurance") || functionName.includes("pool"))
        return "insurance";
    if (functionName.startsWith("getBatch"))
        return "batch";
    if (functionName.startsWith("getDispute"))
        return "dispute";
    if (functionName.includes("Stats") || functionName.includes("leaderboard"))
        return "stats";
    if (functionName.includes("Receipt"))
        return "receipt";
    return "default";
}
export async function readContract(contractAddress, abi, functionName, args = [], options) {
    // Skip caching for non-deterministic reads
    if (options?.skipCache) {
        return await executeRead(contractAddress, abi, functionName, args);
    }
    // Generate cache key
    const argsHash = JSON.stringify(args, (_key, value) => typeof value === "bigint" ? value.toString() : value).slice(0, 100);
    const cacheKey = `read:${contractAddress}:${functionName}:${argsHash}`;
    const category = getCacheCategory(functionName);
    return rpcCache.getOrFetch(cacheKey, () => executeRead(contractAddress, abi, functionName, args), category);
}
async function executeRead(contractAddress, abi, functionName, args) {
    const publicClient = getPublicClient();
    try {
        const result = await publicClient.readContract({
            address: contractAddress,
            abi,
            functionName,
            args: args,
        });
        return result;
    }
    catch (error) {
        const msg = error?.message || String(error);
        throw new Error(`Contract read failed (${functionName}): ${msg.slice(0, 300)}`);
    }
}
