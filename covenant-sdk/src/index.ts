import type { Address, PublicClient, WalletClient, Hash, Chain, Account } from "viem";
import { getContractAddresses, CHAIN_CONFIGS } from "./config.js";
import { CovenantIdentityABI } from "./contracts/CovenantIdentity.js";
import { CovenantEscrowABI } from "./contracts/CovenantEscrow.js";
import type {
  CovenantConfig,
  AgentData,
  TaskData,
  TaskStatus,
  ContractAddresses,
  VerdictRecord,
  CapabilityRecord,
} from "./types.js";
import { TaskStatusEnum, TASK_STATUS_V5 } from "./types.js";
import {
  KEY_SCHEME,
  SUBMISSION_TYPES,
  artifactHashOf,
  attestationArgs,
  encodeAttestation,
  structOf,
  submissionDomain,
} from "@covenant/shared-types";
import type { Hex } from "viem";

export * from "./types.js";
export * from "./config.js";
export { CovenantSDKV5 } from "./v5-extensions.js";

const ZERO_ADDR = "0x0000000000000000000000000000000000000000" as Address;

export class CovenantSDK {
  protected publicClient: PublicClient;
  protected walletClient?: WalletClient;
  private addresses: ContractAddresses;
  protected chain: Chain;
  protected account?: Account;

  constructor(config: CovenantConfig) {
    this.publicClient = config.publicClient;
    this.walletClient = config.walletClient;
    this.account = config.walletClient?.account;
    this.addresses = getContractAddresses(config.chainId, config.contractAddresses);
    this.chain = CHAIN_CONFIGS[config.chainId as keyof typeof CHAIN_CONFIGS]?.chain ?? {
      id: config.chainId,
      name: `Chain ${config.chainId}`,
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [] } },
    };
  }

  // =========================================================================
  // Agent Methods (V5 — CovenantIdentity)
  // =========================================================================

  async getAgent(address: Address): Promise<AgentData> {
    const result = await this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "getAgent",
      args: [address],
    });
    return this.parseAgentData(address, result as readonly unknown[]);
  }

  async getAgentCount(): Promise<bigint> {
    return await this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "totalAgents",
      args: [],
    }) as bigint;
  }

  async isRegistered(address: Address): Promise<boolean> {
    return await this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "isRegistered",
      args: [address],
    }) as boolean;
  }

  async findAgents(capability: string, minReputation?: number, limit = 20): Promise<Address[]> {
    const count = await this.getAgentCount();
    const results: Address[] = [];
    const capHash = BigInt(
      "0x" + Array.from(new TextEncoder().encode(capability))
        .map(b => b.toString(16).padStart(2, "0"))
        .join("")
    ).toString();

    for (let i = 0n; i < count && results.length < limit; i++) {
      try {
        const agentAddr = await this.publicClient.readContract({
          address: this.addresses.CovenantIdentity,
          abi: CovenantIdentityABI,
          functionName: "getAllAgents",
          args: [i, 1n],
        }) as Address;
        if (agentAddr === ZERO_ADDR) continue;
        const hasCap = await this.publicClient.readContract({
          address: this.addresses.CovenantIdentity,
          abi: CovenantIdentityABI,
          functionName: "hasCapability",
          args: [agentAddr, `0x${capHash.padStart(64, "0")}`],
        }) as boolean;
        if (!hasCap) continue;
        if (minReputation !== undefined) {
          const agent = await this.getAgent(agentAddr);
          if (agent.reputation < BigInt(minReputation)) continue;
        }
        results.push(agentAddr);
      } catch {
        continue;
      }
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
          abi: CovenantIdentityABI,
          functionName: "getAllAgents",
          args: [i, 1n],
        }) as Address;
        if (addr !== ZERO_ADDR) results.push(addr);
      } catch {
        continue;
      }
    }
    return results;
  }

  async registerAgent(stake: bigint, metadataRoot: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "register",
      args: [stake, metadataRoot],
      value: stake,
      chain: this.chain,
      account: this.account!,
    });
  }

  // =========================================================================
  // Task Methods (V5 — CovenantEscrow)
  // =========================================================================

  async getTask(taskId: bigint): Promise<TaskData> {
    const result = await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "getTask",
      args: [taskId],
    });
    return this.parseTaskData(taskId, result as readonly unknown[]);
  }

  async getTaskCount(): Promise<bigint> {
    return await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "taskCount",
      args: [],
    }) as bigint;
  }

  async createTask(
    worker: Address,
    amount: bigint,
    deadline: number,
    metaHash: `0x${string}`,
  ): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "createTask",
      args: [worker, amount, deadline, metaHash],
      value: amount,
      chain: this.chain,
      account: this.account!,
    });
  }

  /**
   * Build the attestation a submission needs: the commit, the repository and the
   * tree that will be scored, signed with this wallet's key.
   *
   * `tree` is the git tree id at `commit:path` (`git rev-parse <commit>:<path>`),
   * which anyone can recompute from the repository, so it is not an assertion: a
   * verifier checks it before it scores anything. `keyMaterial` is the commit-signing public key (an armored
   * OpenPGP key or an ssh-ed25519 line), whose sha256 the attestation carries.
   */
  async buildAttestation(input: {
    taskId: bigint;
    repoUrl: string;
    commit: string;
    tree: string;
    path?: string;
    keyMaterial: Hex;
    keyScheme?: number;
    issuedAt?: number;
  }): Promise<string> {
    this.requireWallet();
    const account = this.account!;
    if (!account.signTypedData) {
      throw new Error("this wallet cannot sign typed data; an attestation needs a local key");
    }
    const struct = structOf({
      taskId: input.taskId,
      chainId: this.chain.id,
      escrow: this.addresses.CovenantEscrow,
      worker: account.address,
      repoUrl: input.repoUrl,
      commit: input.commit,
      path: input.path ?? "",
      tree: artifactHashOf(input.tree),
      keyMaterial: input.keyMaterial,
      keyScheme: input.keyScheme ?? KEY_SCHEME.ssh,
      issuedAt: input.issuedAt ?? Math.floor(Date.now() / 1000),
    });
    const workerSignature = await account.signTypedData({
      domain: submissionDomain(struct.chainId, struct.escrow),
      types: SUBMISSION_TYPES,
      primaryType: "Submission",
      message: {
        version: struct.version,
        taskId: struct.taskId,
        chainId: BigInt(struct.chainId),
        escrow: struct.escrow,
        worker: struct.worker,
        commit: struct.commit,
        repoHash: struct.repoHash,
        pathHash: struct.pathHash,
        artifactHash: struct.artifactHash,
        keyFingerprint: struct.keyFingerprint,
        keyScheme: struct.keyScheme,
        issuedAt: struct.issuedAt,
      },
    });
    return encodeAttestation({
      struct,
      repoUrl: input.repoUrl,
      path: input.path ?? "",
      keyMaterial: input.keyMaterial,
      workerSignature,
    });
  }

  /**
   * Submit a deliverable. The attestation is the whole record: the escrow stores
   * its keccak and emits it, so a verifier on another host can check it without
   * this SDK, this server or this machine.
   */
  async submitWork(taskId: bigint, attestation: string): Promise<Hash> {
    this.requireWallet();
    const args = attestationArgs(attestation);
    if (args.struct.taskId !== taskId) {
      throw new Error(`the attestation names task ${args.struct.taskId}, not ${taskId}`);
    }
    if (args.struct.worker.toLowerCase() !== this.account!.address.toLowerCase()) {
      throw new Error(
        `the attestation is signed for ${args.struct.worker}, not for this wallet ${this.account!.address}`
      );
    }
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "submitWork",
      args: [taskId, args.struct, args.repoUrl, args.path, args.keyMaterial, args.workerSignature],
      chain: this.chain,
      account: this.account!,
    });
  }

  /**
   * Record a verifier-signed EIP-712 verdict. The escrow will not release money
   * for a task without one whose score clears `verificationThreshold`.
   */
  async submitVerdict(
    taskId: bigint,
    score: number,
    nonce: bigint,
    issuedAt: bigint,
    verifierSignature: `0x${string}`,
  ): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "submitVerdict",
      args: [taskId, score, nonce, issuedAt, verifierSignature],
      chain: this.chain,
      account: this.account!,
    });
  }

  async hasPassingVerdict(taskId: bigint): Promise<boolean> {
    return (await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "hasPassingVerdict",
      args: [taskId],
    })) as boolean;
  }

  /**
   * The verdict on record for a task, with the threshold it was judged against.
   *
   * `threshold` is a snapshot taken when the verdict was accepted, so a caller
   * comparing `score` to the live bar is asking the wrong question: raising the
   * threshold later cannot invalidate a verdict that already passed. Use
   * `hasPassingVerdict` for the release question, or compare against this.
   */
  async getVerdict(taskId: bigint): Promise<VerdictRecord> {
    const raw = (await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "getVerdict",
      args: [taskId],
    })) as unknown as
      | readonly [number, bigint, bigint, `0x${string}`, number]
      | {
          score: number;
          issuedAt: bigint;
          nonce: bigint;
          deliverableHash: `0x${string}`;
          threshold: number;
        };
    const r = raw as unknown as Record<string, unknown>;
    const arr = raw as readonly unknown[];
    return {
      score: Number(r.score ?? arr[0] ?? 0),
      issuedAt: BigInt((r.issuedAt ?? arr[1] ?? 0n) as bigint),
      nonce: BigInt((r.nonce ?? arr[2] ?? 0n) as bigint),
      deliverableHash: (r.deliverableHash ?? arr[3]) as `0x${string}`,
      threshold: Number(r.threshold ?? arr[4] ?? 0),
    };
  }

  async verdictNonce(taskId: bigint): Promise<bigint> {
    return (await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "verdictNonce",
      args: [taskId],
    })) as bigint;
  }

  /** Arbiter path: split a disputed task's escrow by basis points and close it. */
  async settleDisputedTask(taskId: bigint, clientBps: number): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "settleDisputedTask",
      args: [taskId, clientBps],
      chain: this.chain,
      account: this.account!,
    });
  }

  /**
   * Worker path: release the escrow after the deadline on a passing verdict.
   *
   * The fallback for a client who goes quiet after a good verdict. Single-shot:
   * the task ends Completed. Reverts NotWorker, NotSubmitted, DeadlineNotPassed
   * or NoPassingVerdict.
   */
  async claimVerifiedTask(taskId: bigint): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "claimVerifiedTask",
      args: [taskId],
      chain: this.chain,
      account: this.account!,
    });
  }

  /**
   * Client path: reclaim the escrow when the assigned worker missed the deadline
   * without submitting anything. The window is disjoint from submitWork, which is
   * allowed up to and including the deadline.
   *
   * Reverts NotClient, NotActionable or DeadlineNotPassed. The worker loses
   * reputation for the expiry.
   */
  async refundExpiredTask(taskId: bigint): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "refundExpiredTask",
      args: [taskId],
      chain: this.chain,
      account: this.account!,
    });
  }

  /** The escrow's live release bar, in points out of 100. */
  async verificationThreshold(): Promise<number> {
    const v = await this.publicClient.readContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "verificationThreshold",
      args: [],
    });
    return Number(v as number | bigint);
  }

  async completeTask(taskId: bigint, clientSignature: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "completeTask",
      args: [taskId, clientSignature],
      chain: this.chain,
      account: this.account!,
    });
  }

  async disputeTask(taskId: bigint): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "disputeTask",
      args: [taskId],
      chain: this.chain,
      account: this.account!,
    });
  }

  async cancelTask(taskId: bigint): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "cancelTask",
      args: [taskId],
      chain: this.chain,
      account: this.account!,
    });
  }

  async fundTask(taskId: bigint, amount: bigint): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "fundTask",
      args: [taskId],
      value: amount,
      chain: this.chain,
      account: this.account!,
    });
  }

  async failTask(taskId: bigint, reason: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantEscrow,
      abi: CovenantEscrowABI,
      functionName: "failTask",
      args: [taskId, reason],
      chain: this.chain,
      account: this.account!,
    });
  }

  // =========================================================================
  // Utility Methods
  // =========================================================================

  // =========================================================================
  // Identity methods beyond register/get
  // =========================================================================

  /** Current reputation score for an agent, 0-10000. Zero for a non-agent. */
  async reputationOf(address: Address): Promise<number> {
    const v = await this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "reputationOf",
      args: [address],
    });
    return Number(v as number | bigint);
  }

  /** Add stake to the caller's own agent record. Costs the amount sent. */
  async increaseStake(amount: bigint): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "increaseStake",
      args: [],
      value: amount,
      chain: this.chain,
      account: this.account!,
    });
  }

  /**
   * Withdraw part of the caller's stake.
   *
   * Reverts InsufficientStake if the record holds less, and StakeBelowMinimum if
   * what remains would fall under the contract minimum.
   */
  async withdrawStake(amount: bigint): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "withdrawStake",
      args: [amount],
      chain: this.chain,
      account: this.account!,
    });
  }

  /** Replace the caller's on-chain metadata root. */
  async updateMetadata(newRoot: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "updateMetadata",
      args: [newRoot],
      chain: this.chain,
      account: this.account!,
    });
  }

  /** Deactivate the caller's agent and withdraw the full stake. */
  async deactivate(): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "deactivate",
      args: [],
      chain: this.chain,
      account: this.account!,
    });
  }

  async getCapability(agent: Address, capabilityHash: `0x${string}`): Promise<CapabilityRecord> {
    const r = (await this.publicClient.readContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "getCapability",
      args: [agent, capabilityHash],
    })) as unknown as readonly unknown[];
    const o = r as unknown as Record<string, unknown>;
    return {
      capabilityHash: (o.capabilityHash ?? r[0]) as `0x${string}`,
      expiry: Number(o.expiry ?? r[1] ?? 0),
      valueLimit: BigInt((o.valueLimit ?? r[2] ?? 0n) as bigint),
      revoked: Boolean(o.revoked ?? r[3]),
    };
  }

  /** Grant a capability. An agent may only grant to itself; the owner may grant to anyone. */
  async grantCapability(
    agent: Address,
    capabilityHash: `0x${string}`,
    expiry: number,
    valueLimit: bigint,
  ): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "grantCapability",
      args: [agent, capabilityHash, expiry, valueLimit],
      chain: this.chain,
      account: this.account!,
    });
  }

  /** Revoke a capability. Permanent for that hash: restoring it needs a new grant. */
  async revokeCapability(agent: Address, capabilityHash: `0x${string}`): Promise<Hash> {
    this.requireWallet();
    return await this.walletClient!.writeContract({
      address: this.addresses.CovenantIdentity,
      abi: CovenantIdentityABI,
      functionName: "revokeCapability",
      args: [agent, capabilityHash],
      chain: this.chain,
      account: this.account!,
    });
  }

  async waitForTransaction(hash: Hash) {
    return await this.publicClient.waitForTransactionReceipt({ hash });
  }

  getAddresses(): ContractAddresses {
    return { ...this.addresses };
  }

  // =========================================================================
  // Private Helpers
  // =========================================================================

  protected requireWallet(): void {
    if (!this.walletClient) {
      throw new Error("Wallet client required for write operations. Pass walletClient in config.");
    }
  }

  private parseAgentData(address: Address, result: readonly unknown[]): AgentData {
    return {
      did: address,
      name: "",
      capabilities: [],
      reputation: BigInt(result[2] as number),
      stakedAmount: result[1] as bigint,
      tasksCompleted: 0n,
      tasksFailed: 0n,
      totalValueTransferred: 0n,
      isActive: result[5] as boolean,
      registeredAt: BigInt(result[3] as number),
      walletAddress: result[0] as Address,
    };
  }

  private parseTaskData(taskId: bigint, result: readonly unknown[]): TaskData {
    // viem returns a decoded struct either positionally or by field name
    // depending on the ABI; read whichever is present. Reading only positions
    // turned a real record into BigInt(undefined).
    const raw = result as unknown as Record<string, unknown>;
    const at = (index: number, name: string): unknown => raw[name] ?? result[index];
    const amount = (at(2, "amount") ?? 0n) as bigint;
    return {
      taskId,
      client: at(0, "client") as Address,
      worker: at(1, "worker") as Address,
      payment: amount,
      deadline: BigInt((at(3, "deadline") ?? 0) as number),
      descriptionHash: (at(6, "metaHash") ?? "") as string,
      deliverableHash: "",
      status: this.mapV5Status(Number(at(4, "status") ?? 0)),
      createdAt: 0n,
      completedAt: 0n,
      protocolFee: 0n,
      totalValue: amount,
    };
  }

  /**
   * Map the stored CovenantEscrow V5 status to a name.
   *
   * The order is None, Created, Funded, Submitted, Disputed, Completed, Failed,
   * Cancelled, Settled. The previous map was shifted by one slot and also read
   * the V1 order, so a Funded task reported InProgress, a Completed task reported
   * Disputed, and a Settled task reported Open.
   */
  private mapV5Status(status: number): TaskStatus {
    const name = TASK_STATUS_V5[status];
    if (name === undefined) return "Open";
    if (name === "None") return "Open";
    return name as TaskStatus;
  }

  /** The numeric status as the contract stores it, including Settled. */
  taskStatusOf(task: TaskData): TaskStatusEnum {
    const index = (TASK_STATUS_V5 as readonly string[]).indexOf(String(task.status));
    return index >= 0 ? (index as TaskStatusEnum) : TaskStatusEnum.None;
  }
}
