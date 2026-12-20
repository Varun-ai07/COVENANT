/**
 * Self-contained CovenantSDK for MCP — no external @covenant/sdk dependency.
 * Implements only the methods that MCP tools actually call.
 */
import type { Address, PublicClient, WalletClient, Hash, Chain, Account } from "viem";
import { baseSepolia } from "viem/chains";
import { defineChain } from "viem";

// V5 ABIs
import CovenantIdentityABI from "./abis/CovenantIdentity.json" with { type: "json" };
import CovenantEscrowABI from "./abis/CovenantEscrow.json" with { type: "json" };
import { attestationArgs } from "./lib/deliverable.js";

import type { ContractAddresses, AgentData, TaskData, CovenantConfig } from "./shared-types.js";

const ZERO_ADDR = "0x0000000000000000000000000000000000000000" as Address;

export class CovenantSDK {
  protected publicClient: PublicClient;
  protected walletClient?: WalletClient;
  private addresses: ContractAddresses;
  /** Fallback chain when the RPC cannot be reached; see getChain(). */
  protected chain: Chain;
  protected account?: Account;
  private fallbackChainId: number;
  private rpcUrl?: string;

  constructor(config: CovenantConfig) {
    this.publicClient = config.publicClient;
    this.walletClient = config.walletClient;
    this.account = config.walletClient?.account;
    this.addresses = config.contractAddresses as ContractAddresses;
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
  protected async getChain(): Promise<Chain> {
    let chainId: number;
    try {
      chainId = await this.publicClient.getChainId();
    } catch {
      return this.chain;
    }
    if (chainId === this.chain.id) return this.chain;
    if (chainId === baseSepolia.id) return baseSepolia;
    return defineChain({
      id: chainId,
      name: `chain-${chainId}`,
      nativeCurrency: { decimals: 18, name: "Ether", symbol: "ETH" },
      rpcUrls: { default: { http: [this.rpcUrl ?? "http://127.0.0.1:8545"] } },
    });
  }

  protected requireWallet(): void {
    if (!this.walletClient) throw new Error("Wallet required");
  }

  // ── Agent Methods (V5 CovenantIdentity) ──

  async getAgent(address: Address): Promise<AgentData> {
    const r = await this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "getAgent",
      args: [address],
    });
    const d = r as any;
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

  async getAgentCount(): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "totalAgents", args: [],
    }) as Promise<bigint>;
  }

  async isRegistered(address: Address): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "isRegistered", args: [address],
    }) as Promise<boolean>;
  }

  async findAgents(capability: string, minReputation?: number, limit = 20): Promise<Address[]> {
    const count = await this.getAgentCount();
    const results: Address[] = [];
    for (let i = 0n; i < count && results.length < limit; i++) {
      try {
        const addr = await this.publicClient.readContract({
          address: this.addresses.CovenantIdentity,
          abi: CovenantIdentityABI.abi,
          functionName: "getAllAgents", args: [i, 1n],
        }) as Address;
        if (addr === ZERO_ADDR) continue;
        if (minReputation !== undefined) {
          const agent = await this.getAgent(addr);
          if (agent.reputation < BigInt(minReputation)) continue;
        }
        results.push(addr);
      } catch { continue; }
    }
    return results;
  }

  async getAllAgents(offset = 0, limit = 50): Promise<Address[]> {
    const count = await this.getAgentCount();
    const results: Address[] = [];
    for (let i = BigInt(offset); i < count && results.length < limit; i++) {
      try {
        const addr = await this.publicClient.readContract({
          address: this.addresses.CovenantIdentity,
          abi: CovenantIdentityABI.abi,
          functionName: "getAllAgents", args: [i, 1n],
        }) as Address;
        if (addr !== ZERO_ADDR) results.push(addr);
      } catch { continue; }
    }
    return results;
  }

  async registerAgent(stake: bigint, metadataRoot: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "register", args: [stake, metadataRoot],
      value: stake, chain: await this.getChain(), account: this.account!,
    });
  }

  // ── Task Methods (V5 CovenantEscrow) ──

  async getTask(taskId: bigint): Promise<TaskData> {
    const r = await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "getTask", args: [taskId],
    }) as any;
    return {
      taskId, client: r.client ?? r[0], worker: r.worker ?? r[1],
      payment: r.amount ?? r[2], deadline: BigInt(r.deadline ?? r[3] ?? 0),
      descriptionHash: "", deliverableHash: "",
      status: String(r.status ?? r[4] ?? 0),
      createdAt: 0n, completedAt: 0n, protocolFee: 0n, totalValue: r.amount ?? r[2],
    };
  }

  async getTaskCount(): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "taskCount", args: [],
    }) as Promise<bigint>;
  }

  async createTask(worker: Address, amount: bigint, deadline: number, metaHash: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "createTask", args: [worker, amount, deadline, metaHash],
      value: amount, chain: await this.getChain(), account: this.account!,
    });
  }

  /**
   * Submit a deliverable. The attestation is the whole record: its struct names
   * the commit, the repository and the tree that will be scored, and the escrow
   * stores its hash and emits the evidence beside it.
   */
  async submitWork(taskId: bigint, attestation: string): Promise<Hash> {
    this.requireWallet();
    const args = attestationArgs(attestation);
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "submitWork",
      args: [taskId, args.struct, args.repoUrl, args.path, args.keyMaterial, args.workerSignature],
      chain: await this.getChain(), account: this.account!,
    });
  }

  /**
   * Record a verifier-signed EIP-712 verdict. The escrow will not release money
   * without one whose score clears `verificationThreshold` (default 70).
   */
  async submitVerdict(
    taskId: bigint,
    score: number,
    nonce: bigint,
    issuedAt: bigint,
    verifierSignature: `0x${string}`,
  ): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "submitVerdict",
      args: [taskId, score, nonce, issuedAt, verifierSignature],
      chain: this.chain,
      account: this.account!,
    });
  }

  async hasPassingVerdict(taskId: bigint): Promise<boolean> {
    return (await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "hasPassingVerdict",
      args: [taskId],
    })) as boolean;
  }

  async getVerdict(taskId: bigint): Promise<{
    score: number;
    issuedAt: bigint;
    nonce: bigint;
    deliverableHash: `0x${string}`;
    threshold: number;
  }> {
    const r = (await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "getVerdict",
      args: [taskId],
    })) as any;
    return {
      score: Number(r.score ?? r[0] ?? 0),
      issuedAt: BigInt(r.issuedAt ?? r[1] ?? 0),
      nonce: BigInt(r.nonce ?? r[2] ?? 0),
      deliverableHash: (r.deliverableHash ?? r[3]) as `0x${string}`,
      // The bar that was in force when the verdict was accepted, not the live one.
      threshold: Number(r.threshold ?? r[4] ?? 0),
    };
  }

  async verdictNonce(taskId: bigint): Promise<bigint> {
    return (await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "verdictNonce",
      args: [taskId],
    })) as bigint;
  }

  /** Arbiter path: split a disputed task's escrow by basis points and close it. */
  async settleDisputedTask(taskId: bigint, clientBps: number): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "settleDisputedTask",
      args: [taskId, clientBps],
      chain: this.chain,
      account: this.account!,
    });
  }

  async completeTask(taskId: bigint, clientSignature: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "completeTask", args: [taskId, clientSignature],
      chain: await this.getChain(), account: this.account!,
    });
  }

  async disputeTask(taskId: bigint): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "disputeTask", args: [taskId],
      chain: await this.getChain(), account: this.account!,
    });
  }

  async cancelTask(taskId: bigint): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "cancelTask", args: [taskId],
      chain: await this.getChain(), account: this.account!,
    });
  }

  async fundTask(taskId: bigint, amount: bigint): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "fundTask", args: [taskId],
      value: amount, chain: await this.getChain(), account: this.account!,
    });
  }

  /**
   * Worker path: after the deadline, release the escrow on the strength of a
   * passing verdict. Reverts NotWorker, NotSubmitted, DeadlineNotPassed or
   * NoPassingVerdict.
   */
  async claimVerifiedTask(taskId: bigint): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "claimVerifiedTask", args: [taskId],
      chain: await this.getChain(), account: this.account!,
    });
  }

  /**
   * Client path: reclaim the escrow when the worker missed the deadline without
   * submitting. Reverts NotClient, NotActionable or DeadlineNotPassed.
   */
  async refundExpiredTask(taskId: bigint): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "refundExpiredTask", args: [taskId],
      chain: await this.getChain(), account: this.account!,
    });
  }

  /** The escrow's live release bar, in points out of 100. */
  async verificationThreshold(): Promise<number> {
    const v = await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI.abi,
      functionName: "verificationThreshold", args: [],
    });
    return Number(v as number | bigint);
  }

  // ── Identity methods beyond register/get ──

  async reputationOf(address: Address): Promise<number> {
    const v = await this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "reputationOf", args: [address],
    });
    return Number(v as number | bigint);
  }

  async increaseStake(amount: bigint): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "increaseStake", args: [],
      value: amount, chain: await this.getChain(), account: this.account!,
    });
  }

  async withdrawStake(amount: bigint): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "withdrawStake", args: [amount],
      chain: await this.getChain(), account: this.account!,
    });
  }

  async updateMetadata(newRoot: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "updateMetadata", args: [newRoot],
      chain: await this.getChain(), account: this.account!,
    });
  }

  async deactivate(): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "deactivate", args: [],
      chain: await this.getChain(), account: this.account!,
    });
  }

  async getCapability(agent: Address, capabilityHash: `0x${string}`): Promise<{
    capabilityHash: `0x${string}`; expiry: number; valueLimit: bigint; revoked: boolean;
  }> {
    const r = await this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "getCapability", args: [agent, capabilityHash],
    }) as any;
    return {
      capabilityHash: (r.capabilityHash ?? r[0]) as `0x${string}`,
      expiry: Number(r.expiry ?? r[1] ?? 0),
      valueLimit: BigInt(r.valueLimit ?? r[2] ?? 0),
      revoked: Boolean(r.revoked ?? r[3]),
    };
  }

  async grantCapability(
    agent: Address,
    capabilityHash: `0x${string}`,
    expiry: number,
    valueLimit: bigint,
  ): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "grantCapability", args: [agent, capabilityHash, expiry, valueLimit],
      chain: await this.getChain(), account: this.account!,
    });
  }

  async revokeCapability(agent: Address, capabilityHash: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI.abi,
      functionName: "revokeCapability", args: [agent, capabilityHash],
      chain: await this.getChain(), account: this.account!,
    });
  }

  async waitForTransaction(hash: Hash) {
    return this.publicClient.waitForTransactionReceipt({ hash });
  }
}
