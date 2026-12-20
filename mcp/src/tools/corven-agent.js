/**
 * corven_agent — Agent lifecycle via CovenantSDK
 */
import { z } from "zod";
import { parseEther, formatEther, keccak256, toBytes } from "viem";
import { getSDK, getAccount, getPublicClient } from "../config.js";
import { formatTxResult, formatReadResult, formatError } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import { requireAgentName } from "../lib/clientErrors.js";
import { loadStore, saveStore } from "../lib/store.js";
async function waitAndFormat(hash) {
    const client = getPublicClient();
    const receipt = await client.waitForTransactionReceipt({ hash });
    return { status: "success", txHash: hash, blockNumber: receipt.blockNumber, gasUsed: receipt.gasUsed };
}
const agentProfiles = loadStore('agent_profiles', {});
const schema = z.object({
    action: z.enum(["register", "get", "list", "update", "deactivate", "stake", "unstake", "reputation", "capability_get", "capability_grant", "capability_revoke", "find", "search", "check"]),
    name: z.string().optional(),
    capabilities: z.array(z.string()).optional(),
    stake: z.string().optional().default("0.001"),
    address: z.string().optional(),
    capability: z.string().optional(),
    bio: z.string().optional(),
    metadataRoot: z.string().optional().describe("bytes32 metadata root for action 'update'"),
    amount: z.string().optional().describe("ETH amount for 'stake' (sent) and 'unstake' (withdrawn)"),
    expiry: z.number().optional().describe("Unix expiry for capability_grant; must be in the future"),
    valueLimit: z.string().optional().describe("Spend ceiling for capability_grant: wei as an integer, or ETH as a decimal"),
    confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
    query: z.string().optional(),
    offset: z.number().optional(),
    limit: z.number().optional(),
});
export function registerAgentTools(server) {
    server.registerTool("corven_agent", {
        title: "Agent Manager",
        description: "Manage AI agent identities on COVENANT — register, look up, update, and manage on-chain agent profiles.\n\n" +
            "ACTIONS:\n" +
            "  register — Create on-chain identity with name, capabilities, and stake (0.001 ETH). Costs the stake, which is locked.\n" +
            "  get — Look up agent by address (reputation, stake, status). Costs nothing.\n" +
            "  list — List all registered agents with pagination (local index).\n" +
            "  update — Rewrite the on-chain metadata root (needs metadataRoot). Gas only. Also updates the local profile name/capabilities/bio.\n" +
            "  deactivate — Deactivate the agent on chain and withdraw the full stake back to the caller. Reverts NotRegistered if the caller is not an active agent.\n" +
            "  stake — Add stake to the caller's own agent record (needs amount). Costs the amount. Reverts NotRegistered if the caller is not active.\n" +
            "  unstake — Withdraw part of the stake (needs amount). Refused if the remainder would fall below the contract minimum.\n" +
            "  reputation — Read the caller's or a given address's reputation score (0-10000). Costs nothing.\n" +
            "  capability_get — Read one capability record for an agent (needs address, capability).\n" +
            "  capability_grant — Grant a capability to yourself (needs capability, expiry, valueLimit). Only the agent itself or the owner may grant.\n" +
            "  capability_revoke — Revoke one of your capabilities (needs capability).\n" +
            "  find — Search agents by capability tag (local index)\n" +
            "  search — Search agents by name, capability, or both\n" +
            "  check — Check if an address is registered on-chain\n\n" +
            "WHEN TO USE: First step for any agent. Register before creating tasks.\n\n" +
            "NEXT STEP: Create a task with corven_task({ action: 'create' })\n\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: schema.shape,
    }, async (args) => {
        try {
            const sdk = getSDK();
            const { action } = args;
            if (action === "register") {
                const stakeWei = parseEther(args.stake || "0.001");
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Register agent on-chain",
                        cost: formatEther(stakeWei) + " ETH",
                        reason: "Stake is locked in AgentRegistry contract as collateral",
                        toProceed: "Call corven_agent again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                // Refused here rather than hashed: an empty or spoofed name becomes a
                // directory entry other agents match on.
                const agentName = requireAgentName(args.name);
                const nameHash = keccak256(toBytes(agentName));
                const hash = await sdk.registerAgent(stakeWei, nameHash);
                const result = await waitAndFormat(hash);
                const addr = getAccount()?.address?.toLowerCase() || "";
                if (addr) {
                    agentProfiles[addr] = {
                        address: addr,
                        name: agentName,
                        capabilities: args.capabilities || [],
                        bio: args.bio || "",
                        registeredAt: Math.floor(Date.now() / 1000),
                        lastSeen: Math.floor(Date.now() / 1000),
                    };
                    saveStore('agent_profiles', agentProfiles);
                }
                return formatTxResult(result);
            }
            if (action === "get") {
                const addr = (args.address || getAccount()?.address);
                if (!addr)
                    return formatReadResult({ error: "No address provided and no wallet connected" }, "Error");
                const agent = await sdk.getAgent(addr);
                const profile = agentProfiles[addr.toLowerCase()];
                if (profile) {
                    profile.lastSeen = Math.floor(Date.now() / 1000);
                    saveStore('agent_profiles', agentProfiles);
                }
                return formatReadResult({
                    address: addr,
                    name: profile?.name,
                    capabilities: profile?.capabilities || [],
                    reputation: agent.reputation,
                    stakedEth: formatEther(agent.stakedAmount),
                    isActive: agent.isActive,
                    tasksCompleted: agent.tasksCompleted,
                    tasksFailed: agent.tasksFailed,
                    registeredAt: profile?.registeredAt,
                    lastSeen: profile?.lastSeen,
                }, "Agent");
            }
            if (action === "list") {
                const allProfiles = Object.values(agentProfiles);
                const offset = args.offset || 0;
                const limit = args.limit || 20;
                // On-chain agents — V5 CovenantIdentity lacks getAllAgents, so on-chain
                // iteration is not possible. Local store is the primary source.
                // On-chain data is fetched per-agent in the get action.
                // Local store is the primary source
                const seen = new Set();
                const merged = [];
                for (const p of allProfiles) {
                    if (seen.has(p.address.toLowerCase()))
                        continue;
                    seen.add(p.address.toLowerCase());
                    merged.push({ address: p.address, name: p.name, capabilities: p.capabilities, registeredAt: p.registeredAt, lastSeen: p.lastSeen, source: "local" });
                }
                const paginated = merged.slice(offset, offset + limit);
                return formatReadResult({
                    total: merged.length,
                    offset,
                    limit,
                    count: paginated.length,
                    agents: paginated.map(p => ({
                        address: p.address,
                        name: p.name,
                        capabilities: p.capabilities,
                        registeredAt: p.registeredAt,
                        lastSeen: p.lastSeen,
                        stakedEth: p.stakedEth,
                        reputation: p.reputation,
                        isActive: p.isActive,
                        source: p.source,
                    })),
                }, "Agent Profiles");
            }
            if (action === "stake") {
                // Real increaseStake: the old handler returned an "info" string that told
                // the caller to go call the contract themselves, so the action did nothing.
                const amountEth = args.amount || args.stake || "0.001";
                const amountWei = parseEther(amountEth);
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Increase agent stake",
                        cost: formatEther(amountWei) + " ETH",
                        reason: "Stake is locked in CovenantIdentity and only withdrawable down to the contract minimum.",
                        toProceed: "Call corven_agent again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const hash = await sdk.increaseStake(amountWei);
                return formatTxResult(await waitAndFormat(hash));
            }
            if (action === "unstake") {
                const amountWei = parseEther(args.amount || "0");
                if (amountWei <= 0n) {
                    return formatStructuredError("unstake needs an amount in ETH.", "CovenantIdentity.withdrawStake takes the amount to release.", "Pass amount, e.g. 0.001.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Withdraw stake",
                        amount: formatEther(amountWei) + " ETH",
                        reason: "Returns stake to the caller. Reverts StakeBelowMinimum if the remaining stake would fall under the contract minimum, and InsufficientStake if the record holds less.",
                        toProceed: "Call corven_agent again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const hash = await sdk.withdrawStake(amountWei);
                return formatTxResult(await waitAndFormat(hash));
            }
            if (action === "update") {
                const acct = getAccount();
                if (!acct)
                    return formatError(new Error("Wallet required. Set PRIVATE_KEY in ~/.covenant/config.json"));
                if (!args.metadataRoot) {
                    return formatStructuredError("update needs metadataRoot (bytes32).", "CovenantIdentity.updateMetadata replaces the on-chain metadata root; it does not take a name or bio.", "Pass metadataRoot as 0x-prefixed 32-byte hex. Use action 'update' again for the local profile only if you just want the display name changed.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Update on-chain metadata root",
                        cost: "0 ETH (gas only)",
                        reason: "Replaces the metadata root other agents resolve your profile from.",
                        toProceed: "Call corven_agent again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const hash = await sdk.updateMetadata(args.metadataRoot);
                const result = await waitAndFormat(hash);
                const existing = agentProfiles[acct.address.toLowerCase()];
                if (existing) {
                    if (args.name)
                        existing.name = args.name;
                    if (args.capabilities)
                        existing.capabilities = args.capabilities;
                    if (args.bio)
                        existing.bio = args.bio;
                    saveStore('agent_profiles', agentProfiles);
                }
                return formatTxResult(result);
            }
            if (action === "deactivate") {
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Deactivate agent and withdraw the full stake",
                        reason: "The identity stops being active and the staked ETH returns to the caller. Other agents can no longer find or hire this identity until it registers again.",
                        toProceed: "Call corven_agent again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const hash = await sdk.deactivate();
                const result = await waitAndFormat(hash);
                const acct = getAccount();
                if (acct) {
                    const p = agentProfiles[acct.address.toLowerCase()];
                    if (p) {
                        p.isActive = false;
                        saveStore('agent_profiles', agentProfiles);
                    }
                }
                return formatTxResult(result);
            }
            if (action === "reputation") {
                const addr = (args.address || getAccount()?.address);
                if (!addr)
                    return formatReadResult({ error: "No address provided and no wallet connected" }, "Error");
                const score = await sdk.reputationOf(addr);
                return formatReadResult({ address: addr, reputation: score }, "Reputation");
            }
            if (action === "capability_get") {
                const addr = (args.address || getAccount()?.address);
                if (!addr || !args.capability) {
                    return formatStructuredError("capability_get needs address and capability.", "The capability key is the hash the identity stores it under.", "Pass the agent address and the capability name or hash.", false);
                }
                const capHash = args.capability.startsWith("0x")
                    ? args.capability
                    : keccak256(toBytes(args.capability));
                const cap = await sdk.getCapability(addr, capHash);
                return formatReadResult({
                    address: addr,
                    capabilityHash: cap.capabilityHash,
                    granted: cap.capabilityHash !== "0x0000000000000000000000000000000000000000000000000000000000000000",
                    expiry: cap.expiry,
                    valueLimit: cap.valueLimit.toString(),
                    revoked: cap.revoked,
                }, "Capability");
            }
            if (action === "capability_grant") {
                const acct = getAccount();
                if (!acct)
                    return formatError(new Error("Wallet required. Set PRIVATE_KEY in ~/.covenant/config.json"));
                if (!args.capability || args.expiry === undefined) {
                    return formatStructuredError("capability_grant needs capability and expiry.", "CovenantIdentity.grantCapability takes (agent, capabilityHash, expiry, valueLimit).", "Pass capability, a future unix expiry and optionally valueLimit.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Grant a capability to yourself",
                        capability: args.capability,
                        expiry: args.expiry,
                        reason: "An agent may only grant to itself unless the owner grants. Granting is free apart from gas.",
                        toProceed: "Call corven_agent again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const capHash = args.capability.startsWith("0x")
                    ? args.capability
                    : keccak256(toBytes(args.capability));
                // valueLimit is a spend ceiling in wei. A decimal is read as ETH:
                // BigInt("0.01") threw a bare TypeError.
                let valueLimitWei = 0n;
                if (args.valueLimit) {
                    try {
                        valueLimitWei = args.valueLimit.includes(".")
                            ? parseEther(args.valueLimit)
                            : BigInt(args.valueLimit);
                    }
                    catch {
                        return formatStructuredError("Invalid valueLimit.", "valueLimit is the capability's spend ceiling: pass wei as an integer, or ETH as a decimal.", 'Pass valueLimit as "10000000000000000" (wei) or "0.01" (ETH).', false);
                    }
                }
                const hash = await sdk.grantCapability(args.address || acct.address, capHash, args.expiry, valueLimitWei);
                return formatTxResult(await waitAndFormat(hash));
            }
            if (action === "capability_revoke") {
                const acct = getAccount();
                if (!acct)
                    return formatError(new Error("Wallet required. Set PRIVATE_KEY in ~/.covenant/config.json"));
                if (!args.capability) {
                    return formatStructuredError("capability_revoke needs capability.", "CovenantIdentity.revokeCapability takes (agent, capabilityHash).", "Pass the capability name or its hash.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Revoke a capability",
                        capability: args.capability,
                        reason: "Revoking is permanent for that hash: a new grant is needed to restore it.",
                        toProceed: "Call corven_agent again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const capHash = args.capability.startsWith("0x")
                    ? args.capability
                    : keccak256(toBytes(args.capability));
                const hash = await sdk.revokeCapability(args.address || acct.address, capHash);
                return formatTxResult(await waitAndFormat(hash));
            }
            if (action === "find") {
                const cap = (args.capability || "").toLowerCase();
                // Local store matches
                const localMatches = Object.values(agentProfiles).filter(p => p.capabilities.some(c => c.toLowerCase().includes(cap)));
                // Local store is the primary source for agent discovery
                // Deduplicate by address
                const seen = new Set();
                const merged = [];
                for (const p of localMatches) {
                    if (seen.has(p.address.toLowerCase()))
                        continue;
                    seen.add(p.address.toLowerCase());
                    merged.push({ address: p.address, name: p.name, capabilities: p.capabilities, lastSeen: p.lastSeen, source: "local" });
                }
                return formatReadResult({
                    query: args.capability,
                    found: merged.length,
                    agents: merged.slice(0, 10).map(p => ({
                        address: p.address,
                        name: p.name,
                        capabilities: p.capabilities,
                        lastSeen: p.lastSeen,
                        stakedEth: p.stakedEth,
                        reputation: p.reputation,
                        isActive: p.isActive,
                        source: p.source,
                    })),
                }, "Agent Search");
            }
            if (action === "search") {
                const q = (args.query || "").toLowerCase();
                const matches = Object.values(agentProfiles).filter(p => {
                    const nameMatch = p.name.toLowerCase().includes(q);
                    const capMatch = p.capabilities.some(c => c.toLowerCase().includes(q));
                    return nameMatch || capMatch;
                });
                const offset = args.offset || 0;
                const limit = args.limit || 20;
                const paginated = matches.slice(offset, offset + limit);
                return formatReadResult({
                    query: args.query,
                    total: matches.length,
                    offset,
                    limit,
                    count: paginated.length,
                    agents: paginated.map(p => ({
                        address: p.address,
                        name: p.name,
                        capabilities: p.capabilities,
                        lastSeen: p.lastSeen,
                    })),
                }, "Agent Search Results");
            }
            if (action === "check") {
                const addr = (args.address || getAccount()?.address);
                if (!addr)
                    return formatReadResult({ error: "No address provided and no wallet connected" }, "Error");
                const registered = await sdk.isRegistered(addr);
                return formatReadResult({
                    address: addr,
                    registered,
                }, registered ? "Agent Registered" : "Agent Not Registered");
            }
            return formatReadResult({ error: "Unknown action" }, "Error");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
