/**
 * corven_wallet — Smart wallet (ERC-4337)
 *
 * Consolidates: corven_create_smart_wallet, corven_get_smart_wallet,
 *               corven_set_spending_limit, corven_set_recipient,
 *               corven_emergency_pause
 */
import { z } from "zod";
import { parseEther, formatEther } from "viem";
import { getAccount, getWalletClient, getPublicClient, getExplorerTxUrl } from "../config.js";
import { formatReadResult } from "../handlers/transactions.js";
import { formatSuccess, formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import fs from "node:fs";
import path from "node:path";
const AgentSmartWalletAbi = [
    { type: "constructor", inputs: [
            { name: "_controller", type: "address" },
            { name: "_dailyLimit", type: "uint256" },
            { name: "_perTxLimit", type: "uint256" },
        ], stateMutability: "nonpayable" },
    { type: "receive", stateMutability: "payable" },
    { type: "function", name: "controller", inputs: [], outputs: [{ type: "address" }], stateMutability: "view" },
    { type: "function", name: "dailyLimit", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" },
    { type: "function", name: "perTxLimit", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" },
    { type: "function", name: "dailySpent", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" },
    { type: "function", name: "lastResetDay", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" },
    { type: "function", name: "paused", inputs: [], outputs: [{ type: "bool" }], stateMutability: "view" },
    { type: "function", name: "allowedRecipients", inputs: [{ name: "", type: "address" }], outputs: [{ type: "bool" }], stateMutability: "view" },
    { type: "function", name: "owner", inputs: [], outputs: [{ type: "address" }], stateMutability: "view" },
    { type: "function", name: "getRemainingDailyAllowance", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" },
    { type: "function", name: "getBalance", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" },
    { type: "function", name: "execute", inputs: [
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "data", type: "bytes" },
        ], outputs: [{ name: "result", type: "bytes" }], stateMutability: "nonpayable" },
    { type: "function", name: "setDailyLimit", inputs: [{ name: "_limit", type: "uint256" }], outputs: [], stateMutability: "nonpayable" },
    { type: "function", name: "setPerTxLimit", inputs: [{ name: "_limit", type: "uint256" }], outputs: [], stateMutability: "nonpayable" },
    { type: "function", name: "setRecipient", inputs: [
            { name: "_recipient", type: "address" },
            { name: "_allowed", type: "bool" },
        ], outputs: [], stateMutability: "nonpayable" },
    { type: "function", name: "setPaused", inputs: [{ name: "_paused", type: "bool" }], outputs: [], stateMutability: "nonpayable" },
];
/**
 * AgentSmartWallet is deployed on Base Sepolia, but its source is not in this
 * repository: it went out with the other V1-only contracts in the V5 cleanup, so
 * `npx hardhat compile` here can never produce this artifact. The old message
 * told the caller to compile, which cannot help. Look where a Hardhat build would
 * put the artifact if the source came back, then say what is actually missing.
 */
function loadSmartWalletBytecode() {
    const candidates = [
        "contracts/artifacts/contracts/AgentSmartWallet.sol/AgentSmartWallet.json",
        "contracts/artifacts/contracts/v5/core/AgentSmartWallet.sol/AgentSmartWallet.json",
        "contracts/artifacts/contracts/v2/core/AgentSmartWallet.sol/AgentSmartWallet.json",
    ].flatMap((relative) => [
        path.resolve(process.cwd(), relative),
        path.resolve(process.cwd(), "..", relative),
    ]);
    for (const artifactPath of candidates) {
        if (!fs.existsSync(artifactPath))
            continue;
        const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf-8"));
        if (typeof artifact.bytecode === "string" && artifact.bytecode !== "0x")
            return artifact.bytecode;
    }
    throw new Error("AgentSmartWallet.sol is not in this repository, so there is no bytecode to deploy. " +
        "The wallet this tool reads and drives is the one already deployed (WALLET_ADDRESS, default 0x3c857aADAcFb62F94F121813000E072E788f4d21); " +
        "use get/set actions against it, or add the AgentSmartWallet source back under contracts/contracts/ and compile.");
}
async function deploySmartWallet(controller, dailyLimitWei, perTxLimitWei) {
    const wallet = getWalletClient();
    const publicClient = getPublicClient();
    const account = getAccount();
    if (!wallet || !account) {
        return { status: "error", error: "No wallet client available. Set up a wallet in autonomous mode." };
    }
    try {
        const bytecode = loadSmartWalletBytecode();
        const hash = await wallet.deployContract({
            abi: AgentSmartWalletAbi, bytecode, args: [controller, dailyLimitWei, perTxLimitWei], account,
        });
        console.error(`[TX] Deploy AgentSmartWallet: ${hash}`);
        console.error(`[TX] Explorer: ${getExplorerTxUrl(hash)}`);
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
        return { status: "success", txHash: hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
    }
    catch (error) {
        return { status: "error", error: (error?.message || String(error)).slice(0, 500) };
    }
}
/**
 * Send one call to an AgentSmartWallet and confirm the receipt.
 *
 * The wallet address is supplied by the caller, so it can point at an address
 * with no code. A call to an EOA succeeds as a no-op: the node mines it, the
 * receipt says success, nothing is logged and nothing changes. Every wallet
 * action here used to report its effect from the fact that the receipt came
 * back, which is how "Wallet PAUSED. All outbound transfers frozen." was
 * printed for a freeze that never happened. So: the target must hold code
 * before anything is sent, and the receipt status must be success.
 */
async function executeWalletWrite(walletAddress, functionName, args) {
    const wallet = getWalletClient();
    const publicClient = getPublicClient();
    const account = getAccount();
    if (!wallet || !account) {
        return { status: "error", error: "No wallet client available. Set up a wallet in autonomous mode." };
    }
    try {
        const code = await publicClient.getBytecode({ address: walletAddress });
        if (!code || code === "0x") {
            const chainId = await publicClient.getChainId();
            return {
                status: "error",
                error: `No smart wallet contract at ${walletAddress} on chain ${chainId}. ` +
                    `A call to a plain address is a no-op that still costs gas, so nothing was sent. ` +
                    `Check the address, or deploy a wallet with corven_wallet({ action: 'create' }).`,
            };
        }
        const { request } = await publicClient.simulateContract({
            address: walletAddress, abi: AgentSmartWalletAbi, functionName, args: args, account,
        });
        const hash = await wallet.writeContract(request);
        console.error(`[TX] ${functionName}: ${hash}`);
        const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 60_000 });
        if (receipt.status !== "success") {
            return {
                status: "error",
                error: `The wallet call was mined but reverted (tx ${hash}). Nothing changed.`,
                reason: `receipt status: ${receipt.status}`,
            };
        }
        return { status: "success", txHash: hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
    }
    catch (error) {
        const short = error?.shortMessage || error?.message || String(error);
        return { status: "error", error: `The wallet rejected the call: ${String(short).split("\n")[0].slice(0, 300)}`, reason: String(short) };
    }
}
/** Read a wallet's state after a write, so the report is the chain's answer. */
async function readWalletState(walletAddress, functionName, args = []) {
    const publicClient = getPublicClient();
    // Read through, not from the RPC cache: this is the check that decides
    // whether the write took effect.
    return publicClient.readContract({ address: walletAddress, abi: AgentSmartWalletAbi, functionName, args: args, cacheTime: 0 });
}
function txErrorMessage(result) {
    if (result.status === "error")
        return result.error;
    if (result.status === "prepared")
        return "Transaction prepared but not sent (prepare-only mode).";
    return "Unknown error.";
}
const actionSchema = z.enum([
    "create", "get", "limit", "recipient", "pause",
]);
const schema = z.object({
    action: actionSchema,
    walletAddress: z.string().optional(),
    controller: z.string().optional(),
    dailyLimit: z.string().optional(),
    perTxLimit: z.string().optional(),
    recipient: z.string().optional(),
    allowed: z.boolean().optional(),
    paused: z.boolean().optional(),
    confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});
export function registerWalletTools(server) {
    server.registerTool("corven_wallet", {
        title: "Smart Wallet Manager",
        description: "Programmable ERC-4337 smart wallet with spending limits and whitelists on COVENANT.\n\n" +
            "ACTIONS:\n" +
            "  create — Deploy a new smart wallet (requires controller, dailyLimit, perTxLimit)\n" +
            "  get — Get wallet details and limits (requires walletAddress)\n" +
            "  limit — Set spending limits (requires walletAddress, dailyLimit and/or perTxLimit)\n" +
            "  recipient — Manage recipient whitelist (requires walletAddress, recipient, allowed)\n" +
            "  pause — Emergency pause/unpause (requires walletAddress, paused)\n\n" +
            "WORKFLOW: create → limit (set guardrails) → recipient (whitelist targets) → agent executes within limits\n" +
            "NOTE: Only the controller (human) can set limits, manage whitelist, and pause. The agent (owner) executes within constraints.\n\n" +
            "WHEN TO USE: When you need guardrails on agent spending — daily limits, per-tx caps, and whitelisted recipients.\n\n" +
            "NEXT STEP: Set spending limits with corven_wallet({ action: 'limit' })\n\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: schema.shape,
    }, async (args) => {
        try {
            const { action } = args;
            if (action === "create") {
                if (!args.controller || !args.dailyLimit || !args.perTxLimit) {
                    return formatStructuredError("Missing required fields.", "create requires controller, dailyLimit, and perTxLimit.", "Provide all three parameters.", false);
                }
                const account = getAccount();
                if (!account) {
                    return formatStructuredError("No private key configured.", "Wallet not configured.", "Set up a wallet to perform write operations.", false);
                }
                const dailyLimitWei = parseEther(args.dailyLimit);
                const perTxLimitWei = parseEther(args.perTxLimit);
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Deploy new AgentSmartWallet",
                        cost: "Gas only (contract deployment)",
                        reason: "Creates a new smart wallet with spending limits",
                        toProceed: "Call corven_wallet again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await deploySmartWallet(args.controller, dailyLimitWei, perTxLimitWei);
                if (result.status === "success") {
                    const publicClient = getPublicClient();
                    const receipt = await publicClient.getTransactionReceipt({ hash: result.txHash });
                    return formatSuccess("AgentSmartWallet deployed. Agent = owner, human = controller.", { walletAddress: receipt.contractAddress || "Check Basescan", owner: account.address, controller: args.controller, dailyLimit: `${args.dailyLimit} ETH`, perTxLimit: `${args.perTxLimit} ETH` }, result.txHash, ["Call corven_wallet({ action: 'recipient', walletAddress, recipient, allowed: true }) to whitelist payment targets.", "Call corven_wallet({ action: 'limit', walletAddress, dailyLimit, perTxLimit }) to adjust limits."]);
                }
                return { content: [{ type: "text", text: `Deployment failed: ${txErrorMessage(result)}` }], isError: true };
            }
            if (action === "get") {
                if (!args.walletAddress) {
                    return formatStructuredError("Missing required field.", "get requires walletAddress.", "Provide the wallet address.", false);
                }
                const publicClient = getPublicClient();
                const addr = args.walletAddress;
                const [owner, controller, dailyLimit, perTxLimit, dailySpent, lastResetDay, paused, balance, remainingAllowance] = await Promise.all([
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "owner" }),
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "controller" }),
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "dailyLimit" }),
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "perTxLimit" }),
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "dailySpent" }),
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "lastResetDay" }),
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "paused" }),
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "getBalance" }),
                    publicClient.readContract({ address: addr, abi: AgentSmartWalletAbi, functionName: "getRemainingDailyAllowance" }),
                ]);
                return formatReadResult({
                    walletAddress: args.walletAddress, owner, controller,
                    dailyLimit: formatEther(dailyLimit) + " ETH",
                    perTxLimit: formatEther(perTxLimit) + " ETH",
                    dailySpent: formatEther(dailySpent) + " ETH",
                    remainingDailyAllowance: formatEther(remainingAllowance) + " ETH",
                    lastResetDay: Number(lastResetDay),
                    paused: paused ? "YES" : "NO",
                    balance: formatEther(balance) + " ETH",
                }, `Smart Wallet`);
            }
            if (action === "limit") {
                if (!args.walletAddress) {
                    return formatStructuredError("Missing required field.", "limit requires walletAddress.", "Provide the wallet address.", false);
                }
                if (!args.dailyLimit && !args.perTxLimit) {
                    return formatStructuredError("No limits provided.", "At least one of dailyLimit or perTxLimit must be specified.", "Provide at least one limit.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Update spending limits on wallet",
                        cost: "Gas only",
                        reason: "Changes daily and/or per-transaction spending caps",
                        toProceed: "Call corven_wallet again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const addr = args.walletAddress;
                const results = [];
                if (args.dailyLimit) {
                    const wanted = parseEther(args.dailyLimit);
                    const result = await executeWalletWrite(addr, "setDailyLimit", [wanted]);
                    if (result.status !== "success")
                        return { content: [{ type: "text", text: `Failed: ${txErrorMessage(result)}` }], isError: true };
                    const actual = await readWalletState(addr, "dailyLimit");
                    if (BigInt(actual) !== wanted) {
                        return { content: [{ type: "text", text: `The transaction succeeded but the wallet still reports a daily limit of ${formatEther(BigInt(actual))} ETH, not ${args.dailyLimit}. Nothing to claim; check the wallet contract.` }], isError: true };
                    }
                    results.push(`Daily limit set to ${args.dailyLimit} ETH (read back from the wallet)`);
                }
                if (args.perTxLimit) {
                    const wanted = parseEther(args.perTxLimit);
                    const result = await executeWalletWrite(addr, "setPerTxLimit", [wanted]);
                    if (result.status !== "success")
                        return { content: [{ type: "text", text: `Failed: ${txErrorMessage(result)}` }], isError: true };
                    const actual = await readWalletState(addr, "perTxLimit");
                    if (BigInt(actual) !== wanted) {
                        return { content: [{ type: "text", text: `The transaction succeeded but the wallet still reports a per-tx limit of ${formatEther(BigInt(actual))} ETH, not ${args.perTxLimit}. Nothing to claim; check the wallet contract.` }], isError: true };
                    }
                    results.push(`Per-tx limit set to ${args.perTxLimit} ETH (read back from the wallet)`);
                }
                return formatSuccess("Spending limits updated.", { walletAddress: args.walletAddress, ...(args.dailyLimit && { dailyLimit: `${args.dailyLimit} ETH` }), ...(args.perTxLimit && { perTxLimit: `${args.perTxLimit} ETH` }), changes: results });
            }
            if (action === "recipient") {
                if (!args.walletAddress || !args.recipient || args.allowed === undefined) {
                    return formatStructuredError("Missing required fields.", "recipient requires walletAddress, recipient, and allowed.", "Provide all three parameters.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: args.allowed ? "Whitelist " + args.recipient : "Remove " + args.recipient + " from whitelist",
                        cost: "Gas only",
                        reason: args.allowed ? "Allows wallet to send funds to this address" : "Revokes wallet permission to send to this address",
                        toProceed: "Call corven_wallet again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const addr = args.walletAddress;
                const result = await executeWalletWrite(addr, "setRecipient", [args.recipient, args.allowed]);
                if (result.status !== "success") {
                    return { content: [{ type: "text", text: `Failed: ${txErrorMessage(result)}` }], isError: true };
                }
                const onChain = await readWalletState(addr, "allowedRecipients", [args.recipient]);
                if (Boolean(onChain) !== args.allowed) {
                    return { content: [{ type: "text", text: `The transaction succeeded but the wallet reports allowedRecipients(${args.recipient}) = ${Boolean(onChain)}, not ${args.allowed}. Nothing changed; check the wallet contract.` }], isError: true };
                }
                return formatSuccess(`Recipient ${args.allowed ? "whitelisted" : "removed"} (read back from the wallet).`, { walletAddress: args.walletAddress, recipient: args.recipient, allowed: args.allowed ? "WHITELISTED" : "REMOVED", onChain }, result.txHash);
            }
            if (action === "pause") {
                if (!args.walletAddress || args.paused === undefined) {
                    return formatStructuredError("Missing required fields.", "pause requires walletAddress and paused.", "Provide both parameters.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: args.paused ? "PAUSE wallet" : "UNPAUSE wallet",
                        cost: "Gas only",
                        reason: args.paused ? "Freezes ALL outbound transfers" : "Allows agent to resume transactions",
                        toProceed: "Call corven_wallet again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const addr = args.walletAddress;
                const result = await executeWalletWrite(addr, "setPaused", [args.paused]);
                if (result.status !== "success") {
                    return { content: [{ type: "text", text: `Failed: ${txErrorMessage(result)}` }], isError: true };
                }
                // The receipt only proves the call ran. paused() is the freeze.
                const onChain = Boolean(await readWalletState(addr, "paused"));
                if (onChain !== args.paused) {
                    return { content: [{ type: "text", text: `The transaction succeeded but the wallet reports paused = ${onChain}, not ${args.paused}. The freeze did not take effect.` }], isError: true };
                }
                return formatSuccess(args.paused ? "Wallet PAUSED (paused() now returns true). All outbound transfers frozen." : "Wallet UNPAUSED (paused() now returns false). Agent can resume transactions.", { walletAddress: args.walletAddress, status: onChain ? "PAUSED" : "ACTIVE", pausedOnChain: onChain }, result.txHash);
            }
            return formatReadResult({ error: "Unknown action" }, "Error");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
