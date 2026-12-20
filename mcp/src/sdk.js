import { baseSepolia } from "viem/chains";
import { defineChain } from "viem";
// V5 ABIs
import CovenantIdentityABI from "./abis/CovenantIdentity.json" with { type: "json" };
import CovenantEscrowABI from "./abis/CovenantEscrow.json" with { type: "json" };
import { attestationArgs } from "./lib/deliverable.js";
const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
export class CovenantSDK {
    publicClient;
    walletClient;
    addresses;
    /** Fallback chain when the RPC cannot be reached; see getChain(). */
    chain;
    account;
    fallbackChainId;
    rpcUrl;
    constructor(config) {
        this.publicClient = config.publicClient;
        this.walletClient = config.walletClient;
        this.account = config.walletClient?.account;
        this.addresses = config.contractAddresses;
        this.chain = config.chain ?? baseSepolia;
        this.fallbackChainId = config.chainId ?? this.chain.id;
        this.rpcUrl = config.rpcUrl ?? config.chain?.rpcUrls?.default?.http?.[0];
    }
    /**
     * The chain the connected RPC actually serves.
     *
     * Every write is signed with this id. Hardcoding one (84532) meant a write
     * aimed at a local node or a fork was signed for Base Sepolia and rejected.
     * The RPC's own answer wins; the configured chain is only a fallback for
     * when the node cannot be reached.
     */
    async getChain() {
        let chainId;
        try {
            chainId = await this.publicClient.getChainId();
        }
        catch {
            return this.chain;
        }
        if (chainId === this.chain.id)
            return this.chain;
        if (chainId === baseSepolia.id)
            return baseSepolia;
        return defineChain({
            id: chainId,
            name: `chain-${chainId}`,
            nativeCurrency: { decimals: 18, name: "Ether", symbol: "ETH" },
            rpcUrls: { default: { http: [this.rpcUrl ?? "http://127.0.0.1:8545"] } },
        });
    }
    requireWallet() {
        if (!this.walletClient)
            throw new Error("Wallet required");
    }
    // ── Agent Methods (V5 CovenantIdentity) ──
    async getAgent(address) {
        const r = await this.publicClient.readContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "getAgent",
            args: [address],
        });
        const d = r;
        return {
            did: address, name: "", capabilities: [],
            reputation: BigInt(d.reputation ?? d[2] ?? 0),
            stakedAmount: BigInt(d.stake ?? d[1] ?? 0),
            tasksCompleted: 0n, tasksFailed: 0n, totalValueTransferred: 0n,
            isActive: d.active ?? d[5] ?? false,
            registeredAt: BigInt(d.registeredAt ?? d[3] ?? 0),
            walletAddress: d.owner ?? d[0] ?? ZERO_ADDR,
        };
    }
    async getAgentCount() {
        return this.publicClient.readContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "totalAgents", args: [],
        });
    }
    async isRegistered(address) {
        return this.publicClient.readContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "isRegistered", args: [address],
        });
    }
    async findAgents(capability, minReputation, limit = 20) {
        const count = await this.getAgentCount();
        const results = [];
        for (let i = 0n; i < count && results.length < limit; i++) {
            try {
                const addr = await this.publicClient.readContract({
                    address: this.addresses.CovenantIdentity,
                    abi: CovenantIdentityABI.abi,
                    functionName: "getAllAgents", args: [i, 1n],
                });
                if (addr === ZERO_ADDR)
                    continue;
                if (minReputation !== undefined) {
                    const agent = await this.getAgent(addr);
                    if (agent.reputation < BigInt(minReputation))
                        continue;
                }
                results.push(addr);
            }
            catch {
                continue;
            }
        }
        return results;
    }
    async getAllAgents(offset = 0, limit = 50) {
        const count = await this.getAgentCount();
        const results = [];
        for (let i = BigInt(offset); i < count && results.length < limit; i++) {
            try {
                const addr = await this.publicClient.readContract({
                    address: this.addresses.CovenantIdentity,
                    abi: CovenantIdentityABI.abi,
                    functionName: "getAllAgents", args: [i, 1n],
                });
                if (addr !== ZERO_ADDR)
                    results.push(addr);
            }
            catch {
                continue;
            }
        }
        return results;
    }
    async registerAgent(stake, metadataRoot) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "register", args: [stake, metadataRoot],
            value: stake, chain: await this.getChain(), account: this.account,
        });
    }
    // ── Task Methods (V5 CovenantEscrow) ──
    async getTask(taskId) {
        const r = await this.publicClient.readContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "getTask", args: [taskId],
        });
        return {
            taskId, client: r.client ?? r[0], worker: r.worker ?? r[1],
            payment: r.amount ?? r[2], deadline: BigInt(r.deadline ?? r[3] ?? 0),
            descriptionHash: "", deliverableHash: "",
            status: String(r.status ?? r[4] ?? 0),
            createdAt: 0n, completedAt: 0n, protocolFee: 0n, totalValue: r.amount ?? r[2],
        };
    }
    async getTaskCount() {
        return this.publicClient.readContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "taskCount", args: [],
        });
    }
    async createTask(worker, amount, deadline, metaHash) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "createTask", args: [worker, amount, deadline, metaHash],
            value: amount, chain: await this.getChain(), account: this.account,
        });
    }
    /**
     * Submit a deliverable. The attestation is the whole record: its struct names
     * the commit, the repository and the tree that will be scored, and the escrow
     * stores its hash and emits the evidence beside it.
     */
    async submitWork(taskId, attestation) {
        this.requireWallet();
        const args = attestationArgs(attestation);
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "submitWork",
            args: [taskId, args.struct, args.repoUrl, args.path, args.keyMaterial, args.workerSignature],
            chain: await this.getChain(), account: this.account,
        });
    }
    /**
     * Record a verifier-signed EIP-712 verdict. The escrow will not release money
     * without one whose score clears `verificationThreshold` (default 70).
     */
    async submitVerdict(taskId, score, nonce, issuedAt, verifierSignature) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "submitVerdict",
            args: [taskId, score, nonce, issuedAt, verifierSignature],
            chain: this.chain,
            account: this.account,
        });
    }
    async hasPassingVerdict(taskId) {
        return (await this.publicClient.readContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "hasPassingVerdict",
            args: [taskId],
        }));
    }
    async getVerdict(taskId) {
        const r = (await this.publicClient.readContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "getVerdict",
            args: [taskId],
        }));
        return {
            score: Number(r.score ?? r[0] ?? 0),
            issuedAt: BigInt(r.issuedAt ?? r[1] ?? 0),
            nonce: BigInt(r.nonce ?? r[2] ?? 0),
            deliverableHash: (r.deliverableHash ?? r[3]),
            // The bar that was in force when the verdict was accepted, not the live one.
            threshold: Number(r.threshold ?? r[4] ?? 0),
        };
    }
    async verdictNonce(taskId) {
        return (await this.publicClient.readContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "verdictNonce",
            args: [taskId],
        }));
    }
    /** Arbiter path: split a disputed task's escrow by basis points and close it. */
    async settleDisputedTask(taskId, clientBps) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "settleDisputedTask",
            args: [taskId, clientBps],
            chain: this.chain,
            account: this.account,
        });
    }
    async completeTask(taskId, clientSignature) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "completeTask", args: [taskId, clientSignature],
            chain: await this.getChain(), account: this.account,
        });
    }
    async disputeTask(taskId) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "disputeTask", args: [taskId],
            chain: await this.getChain(), account: this.account,
        });
    }
    async cancelTask(taskId) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "cancelTask", args: [taskId],
            chain: await this.getChain(), account: this.account,
        });
    }
    async fundTask(taskId, amount) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "fundTask", args: [taskId],
            value: amount, chain: await this.getChain(), account: this.account,
        });
    }
    /**
     * Worker path: after the deadline, release the escrow on the strength of a
     * passing verdict. Reverts NotWorker, NotSubmitted, DeadlineNotPassed or
     * NoPassingVerdict.
     */
    async claimVerifiedTask(taskId) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "claimVerifiedTask", args: [taskId],
            chain: await this.getChain(), account: this.account,
        });
    }
    /**
     * Client path: reclaim the escrow when the worker missed the deadline without
     * submitting. Reverts NotClient, NotActionable or DeadlineNotPassed.
     */
    async refundExpiredTask(taskId) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "refundExpiredTask", args: [taskId],
            chain: await this.getChain(), account: this.account,
        });
    }
    /** The escrow's live release bar, in points out of 100. */
    async verificationThreshold() {
        const v = await this.publicClient.readContract({
            address: this.addresses.CovenantEscrow,
            abi: CovenantEscrowABI.abi,
            functionName: "verificationThreshold", args: [],
        });
        return Number(v);
    }
    // ── Identity methods beyond register/get ──
    async reputationOf(address) {
        const v = await this.publicClient.readContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "reputationOf", args: [address],
        });
        return Number(v);
    }
    async increaseStake(amount) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "increaseStake", args: [],
            value: amount, chain: await this.getChain(), account: this.account,
        });
    }
    async withdrawStake(amount) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "withdrawStake", args: [amount],
            chain: await this.getChain(), account: this.account,
        });
    }
    async updateMetadata(newRoot) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "updateMetadata", args: [newRoot],
            chain: await this.getChain(), account: this.account,
        });
    }
    async deactivate() {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "deactivate", args: [],
            chain: await this.getChain(), account: this.account,
        });
    }
    async getCapability(agent, capabilityHash) {
        const r = await this.publicClient.readContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "getCapability", args: [agent, capabilityHash],
        });
        return {
            capabilityHash: (r.capabilityHash ?? r[0]),
            expiry: Number(r.expiry ?? r[1] ?? 0),
            valueLimit: BigInt(r.valueLimit ?? r[2] ?? 0),
            revoked: Boolean(r.revoked ?? r[3]),
        };
    }
    async grantCapability(agent, capabilityHash, expiry, valueLimit) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "grantCapability", args: [agent, capabilityHash, expiry, valueLimit],
            chain: await this.getChain(), account: this.account,
        });
    }
    async revokeCapability(agent, capabilityHash) {
        this.requireWallet();
        return this.walletClient.writeContract({
            address: this.addresses.CovenantIdentity,
            abi: CovenantIdentityABI.abi,
            functionName: "revokeCapability", args: [agent, capabilityHash],
            chain: await this.getChain(), account: this.account,
        });
    }
    async waitForTransaction(hash) {
        return this.publicClient.waitForTransactionReceipt({ hash });
    }
}
