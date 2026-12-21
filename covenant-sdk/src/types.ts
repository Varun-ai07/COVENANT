import type { Address, PublicClient, WalletClient } from "viem";

// ============================================================================
// Re-export canonical types from @covenant/shared-types
// ============================================================================

export type {
  ContractAddresses,
  AgentData,
  TaskData,
  ReceiptData,
  BidData,
  CollectiveData,
  TaskStatus,
} from "@covenant/shared-types";

// ============================================================================
// V5 on-chain enums and records
// ============================================================================

/**
 * CovenantEscrow.TaskStatus, by the value the contract actually stores.
 *
 * `Settled` was appended by the contract so every older slot keeps its number.
 * Anything that switches on a status has to handle it: a disputed task closed by
 * the arbiter ends there, not on Completed or Failed.
 */
export enum TaskStatusEnum {
  None = 0,
  Created = 1,
  Funded = 2,
  Submitted = 3,
  Disputed = 4,
  Completed = 5,
  Failed = 6,
  Cancelled = 7,
  Settled = 8,
}

/** Human names, indexed by the stored enum value. */
export const TASK_STATUS_V5 = [
  "None",
  "Created",
  "Funded",
  "Submitted",
  "Disputed",
  "Completed",
  "Failed",
  "Cancelled",
  "Settled",
] as const;

export type TaskStatusNameV5 = (typeof TASK_STATUS_V5)[number];

/** CovenantArbitration.DisputeRuling, by the value the contract stores. */
export enum DisputeRuling {
  None = 0,
  ClientWins = 1,
  WorkerWins = 2,
  Split = 3,
}

export const DISPUTE_RULING = ["None", "ClientWins", "WorkerWins", "Split"] as const;

/**
 * CovenantEscrow.VerdictRecord as the contract returns it.
 *
 * `threshold` is the release bar that was in force when the verdict was
 * accepted, not the live one: raising the bar later cannot strand a task that
 * already passed, so a caller comparing a score must compare it to this.
 */
export interface VerdictRecord {
  score: number;
  issuedAt: bigint;
  nonce: bigint;
  deliverableHash: `0x${string}`;
  threshold: number;
  /**
   * The address that signed the verdict, or null while the escrow behind the proxy
   * is the implementation that does not record one (see verdict.ts).
   */
  signer: `0x${string}` | null;
}

/** CovenantArbitration.DisputeStorage as the contract returns it. */
export interface DisputeRecord {
  taskId: bigint;
  disputant: Address;
  ruling: DisputeRuling;
  /** The worker's share of a Split award. The client receives 10000 - splitBps. */
  workerSplitBps: number;
  createdAt: number;
  evidenceHash: `0x${string}`;
  clientStake: bigint;
  workerStake: bigint;
  settled: boolean;
}

/** CovenantIdentity.AgentRecordStorage as the contract returns it. */
export interface AgentRecord {
  wallet: Address;
  stake: bigint;
  reputation: number;
  registeredAt: number;
  lastActivity: number;
  active: boolean;
}

/** CovenantIdentity.CapabilityStorage as the contract returns it. */
export interface CapabilityRecord {
  capabilityHash: `0x${string}`;
  expiry: number;
  valueLimit: bigint;
  revoked: boolean;
}

/** CovenantSettlement.StreamStorage as the contract returns it. */
export interface StreamRecord {
  payer: Address;
  payee: Address;
  ratePerSecond: bigint;
  startTime: number;
  endTime: number;
  deposited: bigint;
  streamed: bigint;
  active: boolean;
}

export {
  TASK_STATUS,
  PRIORITY_LEVEL,
  RECEIPT_TYPE,
  BASE_SEPOLIA_ADDRESSES,
} from "@covenant/shared-types";

// ============================================================================
// V2 Types
// ============================================================================

/**
 * ERC-8004 Receipt type enum (mirrors on-chain ReceiptVerifier.ReceiptType)
 */
export enum ReceiptType {
  TaskCompleted = 0,
  AgentVerified = 1,
  DisputeResolved = 2,
  InsuranceClaimed = 3,
  MilestoneReached = 4,
  ReputationUpdated = 5,
}

/**
 * V2 Receipt data from ReceiptVerifier v2
 */
export interface ReceiptDataV2 {
  receiptId: `0x${string}`;
  issuer: Address;
  counterparty: Address;
  receiptType: number;
  dataHash: `0x${string}`;
  timestamp: bigint;
  isValid: boolean;
}

/**
 * Insurance claim data
 */
export interface InsuranceClaimData {
  claimant: Address;
  taskId: bigint;
  amount: bigint;
  paid: boolean;
  timestamp: bigint;
}

/**
 * Insurance pool member info
 */
export interface MemberInfo {
  active: boolean;
  contributed: bigint;
}

/**
 * Dispute data from DisputeResolution
 */
export interface DisputeData {
  taskId: bigint;
  filedBy: Address;
  bondAmount: bigint;
  votingEndsAt: bigint;
  resolved: boolean;
  workerWins: boolean;
  workerShare: bigint;
}

// ============================================================================
// Configuration Types
// ============================================================================

/**
 * V2 contract addresses
 */
export interface V2ContractAddresses {
  AgentRegistry: Address;
  TaskEscrow: Address;
  ReceiptVerifier: Address;
  InsurancePool: Address;
  DisputeResolution: Address;
}

/**
 * SDK configuration
 */
export interface CovenantConfig {
  /** Chain ID (84532 for Base Sepolia, 8453 for Base Mainnet) */
  chainId: number;
  /** Viem public client for reading */
  publicClient: PublicClient;
  /** Optional wallet client for writing */
  walletClient?: WalletClient;
  /** Custom contract addresses (optional - uses defaults if not provided) */
  contractAddresses?: PartialContractAddresses;
}

/**
 * V2 SDK configuration — extends base config with version selection
 */
export interface CovenantConfigV2 extends CovenantConfig {
  /** SDK version — "v2" enables v2 contract methods */
  version: "v2";
  /** Custom v2 contract addresses (optional - uses defaults if not provided) */
  v2ContractAddresses?: Partial<V2ContractAddresses>;
}

/**
 * Partial contract addresses - only specify what you want to override
 */
export interface PartialContractAddresses {
  // Core Protocol
  AgentRegistry?: Address;
  TaskEscrow?: Address;
  ReceiptVerifier?: Address;
  // Market & Batching
  OpenTaskMarket?: Address;
  ParallelTaskBatch?: Address;
  // Collective & Insurance
  AgentCollective?: Address;
  AgentInsurance?: Address;
  // Dispute Resolution
  DisputeArbitration?: Address;
  // ZK Verifiers
  Groth16VerifierCapability?: Address;
  CapabilityVerifier?: Address;
  Groth16VerifierReputation?: Address;
  ReputationVerifier?: Address;
  // Router & Integration
  COVENANTRouter?: Address;
  LitProtocolIntegration?: Address;
  // Wallet
  AgentWallet?: Address;
}

// ============================================================================
// Viem Type Re-exports
// ============================================================================

// Re-export viem types that SDK consumers need
export type { Address, PublicClient, WalletClient } from "viem";
export type { Hash, Log, TransactionReceipt } from "viem";
