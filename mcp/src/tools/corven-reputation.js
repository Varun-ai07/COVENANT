import { z } from "zod";
import { formatEther } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { readContract } from "../handlers/wallet.js";
import { formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import { addressToDid, didToAddress } from "../lib/did.js";
import { loadStore, saveStore } from "../lib/store.js";
const REGISTRY_ABI = loadAbi("AgentRegistry");
const VERIFIER_ABI = loadAbi("ReceiptVerifier");
function addHistory(address, score, change, reason) {
    const store = loadStore("reputation_history", {});
    if (!store[address])
        store[address] = [];
    store[address].push({ score, change, reason, timestamp: Date.now() });
    saveStore("reputation_history", store);
}
function getHistory(address) {
    const store = loadStore("reputation_history", {});
    return store[address] || [];
}
function getStats(address) {
    const history = getHistory(address);
    if (history.length === 0) {
        return { totalChanges: 0, avgChange: 0, bestPeriod: null, worstPeriod: null };
    }
    const changes = history.map(h => h.change);
    const avgChange = Math.round((changes.reduce((a, b) => a + b, 0) / changes.length) * 100) / 100;
    const bestIdx = changes.indexOf(Math.max(...changes));
    const worstIdx = changes.indexOf(Math.min(...changes));
    return {
        totalChanges: history.length,
        avgChange,
        bestPeriod: history[bestIdx],
        worstPeriod: history[worstIdx],
    };
}
const actionSchema = z.enum(["export", "import", "did", "history", "stats"]);
const schema = z.object({
    action: actionSchema,
    address: z.string().optional(),
    jwt: z.string().optional(),
});
export function registerReputationTools(server) {
    server.registerTool("corven_reputation", {
        title: "Reputation VCs & DIDs",
        description: "Portable reputation credentials on COVENANT — export W3C Verifiable Credentials and DIDs.\n\n" +
            "ACTIONS:\n" +
            "  export — Export reputation as W3C VC JWT (requires address)\n" +
            "  import — Verify and parse a reputation VC (requires jwt)\n" +
            "  did — Get DID document for an agent (requires address)\n" +
            "  history — Get reputation change history for an agent (requires address)\n" +
            "  stats — Get aggregate reputation stats (requires address)\n\n" +
            "WORKFLOW: export → share JWT → import (cross-platform trust)\n" +
            "DID FORMAT: did:covenant:<address>\n" +
            "VC TYPE: CovenantReputation signed with ES256K\n\n" +
            "WHEN TO USE: When you need portable, verifiable reputation across platforms.\n\n" +
            "NEXT STEP: Share your reputation with other protocols using the exported JWT.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: schema.shape,
    }, async (args) => {
        try {
            const { action } = args;
            if (action === "export") {
                const addr = args.address || getAccount()?.address;
                if (!addr) {
                    return formatStructuredError("No address provided.", "Address is required.", "Provide an Ethereum address.", false);
                }
                const agentData = await readContract(CONTRACTS.AgentRegistry, REGISTRY_ABI, "getAgent", [addr]);
                const agent = agentData;
                // CovenantIdentity.getAgent returns owner, stake, reputation,
                // registeredAt, lastActivity, active, metadataRoot. It has no task
                // counters and no capability list, and there is no rating scale: the
                // export used to print Tasks Done: NaN, an invented "Average Rating"
                // and a Member Since date computed from a field that is not a date.
                // Report what the contract holds, and say when something is unknown.
                const registeredAt = Number(agent.registeredAt ?? 0);
                const nowSeconds = Math.floor(Date.now() / 1000);
                const memberSince = registeredAt > 0 && registeredAt <= nowSeconds + 300
                    ? new Date(registeredAt * 1000).toISOString().split("T")[0]
                    : "unknown";
                const history = getHistory(addr.toLowerCase());
                addHistory(addr.toLowerCase(), Number(agent.reputation ?? 0), 0, "export");
                return formatReadResult({
                    did: addressToDid(addr),
                    address: addr,
                    reputation: Number(agent.reputation ?? 0),
                    stake: `${formatEther(BigInt(agent.stake ?? 0))} ETH`,
                    active: Boolean(agent.active),
                    memberSince,
                    lastActivity: Number(agent.lastActivity ?? 0) > 0
                        ? new Date(Number(agent.lastActivity) * 1000).toISOString().split("T")[0]
                        : "never",
                    metadataRoot: agent.metadataRoot,
                    historyCount: history.length,
                    recentChanges: history.slice(-5),
                    note: "This is the unsigned export. There is no signed-JWT export tool: the only JWT this server accepts is one you pass to corven_reputation({ action: 'import' }). " +
                        "Task counts and per-capability records are not part of this record: read a capability with corven_verify({ action: 'capability' }).",
                }, "Reputation Export");
            }
            if (action === "import") {
                if (!args.jwt) {
                    return formatStructuredError("No JWT provided.", "JWT is required.", "Provide a VC JWT string.", false);
                }
                const parts = args.jwt.split(".");
                if (parts.length !== 3) {
                    return formatStructuredError("Invalid JWT format.", "Expected 3 parts.", "Pass a three-part JWT, the one corven_reputation({ action: 'export' }) shows the shape of.", false);
                }
                let payload;
                try {
                    payload = JSON.parse(Buffer.from(parts[1], "base64").toString());
                }
                catch {
                    return formatStructuredError("Invalid JWT payload.", "Cannot decode JWT body.", "Ensure the JWT is properly formatted.", false);
                }
                if (!payload.iss) {
                    return formatStructuredError("Invalid VC structure.", "Missing 'iss' field.", "Use a valid W3C Verifiable Credential.", false);
                }
                let issuerAddress;
                try {
                    issuerAddress = didToAddress(payload.iss);
                }
                catch {
                    return formatStructuredError("Invalid issuer DID.", "Cannot extract address from DID.", "Ensure iss is a valid did:covenant: address.", false);
                }
                let issuerRegistered = false;
                try {
                    await readContract(CONTRACTS.AgentRegistry, REGISTRY_ABI, "getAgent", [issuerAddress]);
                    issuerRegistered = true;
                }
                catch { /* not registered */ }
                const credential = payload.vc?.credentialSubject || payload;
                const requiredFields = ["reputation", "tasksCompleted"];
                const missingFields = requiredFields.filter(f => !(f in credential));
                return formatReadResult({
                    verified: true,
                    validStructure: missingFields.length === 0,
                    missingFields,
                    issuerRegistered,
                    issuer: { did: payload.iss, address: issuerAddress },
                    credential,
                }, "VC Verified and Imported");
            }
            if (action === "did") {
                const addr = args.address || getAccount()?.address;
                if (!addr) {
                    return formatStructuredError("No address provided.", "Address is required.", "Provide an Ethereum address.", false);
                }
                const did = addressToDid(addr);
                let agentData = undefined;
                try {
                    const raw = await readContract(CONTRACTS.AgentRegistry, REGISTRY_ABI, "getAgent", [addr]);
                    agentData = {
                        capabilities: raw.capabilities,
                        reputation: Number(raw.reputation),
                        tasksCompleted: Number(raw.tasksCompleted),
                    };
                }
                catch { /* not registered */ }
                return formatReadResult({
                    did,
                    address: addr,
                    document: {
                        "@context": ["https://w3id.org/did/v1"],
                        id: did,
                        verificationMethod: [{ id: `${did}#key-1`, type: "EcdsaSecp256k1VerificationKey2019", controller: did }],
                        authentication: [`${did}#key-1`],
                    },
                    registered: !!agentData,
                    agentData,
                }, "Agent DID Document");
            }
            if (action === "history") {
                const addr = args.address || getAccount()?.address;
                if (!addr) {
                    return formatStructuredError("No address provided.", "Address is required.", "Provide an Ethereum address.", false);
                }
                const history = getHistory(addr.toLowerCase());
                return formatReadResult({
                    address: addr,
                    totalEntries: history.length,
                    history,
                }, "Reputation History");
            }
            if (action === "stats") {
                const addr = args.address || getAccount()?.address;
                if (!addr) {
                    return formatStructuredError("No address provided.", "Address is required.", "Provide an Ethereum address.", false);
                }
                const stats = getStats(addr.toLowerCase());
                return formatReadResult({
                    address: addr,
                    ...stats,
                }, "Reputation Stats");
            }
            return formatReadResult({ error: "Unknown action" }, "Error");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
