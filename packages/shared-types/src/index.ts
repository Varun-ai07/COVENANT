/**
 * @covenant/shared-types — Canonical type definitions for COVENANT protocol.
 *
 * Both covenant-sdk and @covenant/mcp import from this package to avoid
 * type duplication. SDK consumers get bigint types; MCP consumers get
 * JSON-serializable types via the adapter functions below.
 */
import type { Address } from "viem";

// ============================================================================
// Contract Addresses (canonical)
// ============================================================================

export interface ContractAddresses {
  // V1 names (backward compat)
  AgentRegistry: Address;
  TaskEscrow: Address;
  ReceiptVerifier: Address;
  OpenTaskMarket: Address;
  ParallelTaskBatch: Address;
  AgentCollective: Address;
  AgentInsurance: Address;
  DisputeArbitration: Address;
  Groth16VerifierCapability: Address;
  CapabilityVerifier: Address;
  Groth16VerifierReputation: Address;
  ReputationVerifier: Address;
  COVENANTRouter: Address;
  LitProtocolIntegration: Address;
  MultiTokenEscrow: Address;
  AgentSmartWallet: Address;
  CovenantPaymaster: Address;
  TrainingMarketplace: Address;
  GrantProgram: Address;
  AutoVerifier: Address;
  MultiPartyReview: Address;
  ClientReputation: Address;
  StakeSlashing: Address;
  MilestoneVerification: Address;
  RevisionManager: Address;
  AgentWallet: Address;
  // V5 contracts
  CovenantIdentity: Address;
  CovenantEscrow: Address;
  CovenantSettlement: Address;
  CovenantArbitration: Address;
  CovenantAttestation: Address;
  CovenantGovernance: Address;
  InsurancePool: Address;
}

export type PartialContractAddresses = Partial<ContractAddresses>;

// ============================================================================
// Task Status (canonical)
// ============================================================================

export const TASK_STATUS = {
  0: "Created",
  1: "Funded",
  2: "InProgress",
  3: "Submitted",
  4: "Completed",
  5: "Failed",
  6: "Disputed",
  7: "Cancelled",
} as const;

export type TaskStatusName = (typeof TASK_STATUS)[keyof typeof TASK_STATUS];

export type TaskStatus =
  | "Open"
  | "Created"
  | "Funded"
  | "InProgress"
  | "Submitted"
  | "Completed"
  | "Disputed"
  | "Failed"
  | "Cancelled"
  /** CovenantEscrow V5 appends Settled: a disputed task closed by the arbiter. */
  | "Settled";

// ============================================================================
// Priority Levels
// ============================================================================

export const PRIORITY_LEVEL = {
  0: "Low",
  1: "Medium",
  2: "High",
  3: "Urgent",
} as const;

export type PriorityLevel = keyof typeof PRIORITY_LEVEL;

// ============================================================================
// Receipt Types (ERC-8004)
// ============================================================================

export const RECEIPT_TYPE = {
  0: "TaskCompleted",
  1: "AgentVerified",
  2: "DisputeResolved",
  3: "InsuranceClaimed",
  4: "MilestoneReached",
  5: "ReputationUpdated",
} as const;

export type ReceiptTypeName = (typeof RECEIPT_TYPE)[keyof typeof RECEIPT_TYPE];

// ============================================================================
// Agent Data (SDK-native, bigint)
// ============================================================================

export interface AgentData {
  did: `0x${string}`;
  name: string;
  capabilities: string[];
  reputation: bigint;
  stakedAmount: bigint;
  tasksCompleted: bigint;
  tasksFailed: bigint;
  totalValueTransferred: bigint;
  isActive: boolean;
  registeredAt: bigint;
  walletAddress: Address;
}

// ============================================================================
// Task Data (SDK-native, bigint)
// ============================================================================

export interface TaskData {
  taskId: bigint;
  client: Address;
  worker: Address;
  payment: bigint;
  deadline: bigint;
  descriptionHash: string;
  deliverableHash: string;
  status: TaskStatus;
  createdAt: bigint;
  completedAt: bigint;
  protocolFee: bigint;
  totalValue: bigint;
}

// ============================================================================
// Receipt Data (SDK-native, bigint)
// ============================================================================

export interface ReceiptData {
  receiptId: bigint;
  issuer: Address;
  counterparty: Address;
  interactionType: string;
  dataHash: `0x${string}`;
  timestamp: bigint;
  verified: boolean;
}

// ============================================================================
// Bid Data
// ============================================================================

export interface BidData {
  taskId: bigint;
  bidder: Address;
  price: bigint;
  timeEstimate: bigint;
  proposalHash: string;
  bidAt: bigint;
  isSelected: boolean;
}

// ============================================================================
// Collective Data
// ============================================================================

export interface CollectiveData {
  collectiveId: bigint;
  creator: Address;
  members: Address[];
  contributions: bigint[];
  totalFunded: bigint;
  selectedWorker: Address;
  taskId: bigint;
  status: "Open" | "Funded" | "InProgress" | "Completed";
  createdAt: bigint;
}

// ============================================================================
// Protocol Stats
// ============================================================================

export interface ProtocolStats {
  totalAgents: number;
  totalTasks: number;
  completedTasks: number;
  totalVolume: string;
  totalFees: string;
  activeAgents: number;
}

// ============================================================================
// MCP-Specific Types (JSON-serializable for JSON-RPC)
// ============================================================================

export type WalletMode = "autonomous" | "prepare-only";

export interface TxSuccess {
  status: "success";
  txHash: `0x${string}`;
  blockNumber: bigint;
  gasUsed: bigint;
}

export interface TxPrepared {
  status: "prepared";
  to: Address;
  data: `0x${string}`;
  value: bigint;
  chainId: number;
  nonce: number;
  expiresAt: number;
}

export interface TxError {
  status: "error";
  error: string;
  reason?: string;
}

export type TxResult = TxSuccess | TxPrepared | TxError;

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

// ============================================================================
// Base Sepolia Addresses (default)
// ============================================================================

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

// The V5 entries below are the UUPS proxies recorded in
// contracts/v5/deployed-addresses.json. They are the same addresses the MCP, the
// CLI and the Python SDK ship; scripts/check-addresses.mjs fails the build when
// any of the four disagree.
export const BASE_SEPOLIA_ADDRESSES: ContractAddresses = {
  AgentRegistry: "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf",
  TaskEscrow: "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61",
  ReceiptVerifier: "0xc05735483E687FeAa55A4969bd92bEEC29339921",
  OpenTaskMarket: "0xF163007a42f00dB4D1296186A9BD07B28fe2a4a7",
  ParallelTaskBatch: "0x24C038325e00A0A4b3798C5cC42fB0b24899ffA1",
  AgentCollective: "0x2F23aC943379C48D9195c0168B7d5f229a2aCEC4",
  AgentInsurance: "0x3D574639C9e45D4C72048E7955131B5af158b6d3",
  DisputeArbitration: "0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e",
  Groth16VerifierCapability: "0xd7108ed5C8577B30f6FC024319ebE8B380DaAb85",
  CapabilityVerifier: "0x628CB2cA13f6FeAc48e0f24f45C3AF2Dbb1c02Fb",
  Groth16VerifierReputation: "0xbe6AfBa53E06099410d78d56A75b689dfCa6532F",
  ReputationVerifier: "0x3a5141b2dD161d7791B681AE10330F30959300ee",
  COVENANTRouter: "0xD139a54CcE4d34ebD893E47d8bFA4fcA14f6d022",
  LitProtocolIntegration: "0x9322B12111699Dd05DD3d0c5D8D08b764051A89f",
  MultiTokenEscrow: "0x4E513ca07639eB97196cBd68bca2C2d779938473",
  AgentSmartWallet: "0x3c857aADAcFb62F94F121813000E072E788f4d21",
  CovenantPaymaster: "0xd1C5265eF0Cb20c2bBE697d296bAF924754A5fd1",
  TrainingMarketplace: "0xBA38Ee1b7132aC7A5F120F9c0D0b7316bCB0D988",
  GrantProgram: "0xC3fA6e58D951Bb170E124009B3b6513468DC87de",
  AutoVerifier: "0xad7A6453447d720b715E106F2e331fAcfb4B21d1",
  MultiPartyReview: "0x8B1D433D1f744004c7E375e07143869FeA4482F1",
  ClientReputation: "0x4de4694b5a509081949BA599e8AB9Fa9784188d9",
  StakeSlashing: "0x3b56AB51e2D34d403aaB3D3F89c3Cee57DFFD946",
  MilestoneVerification: "0x2aC422503988556645e7923E9CBCb2DB68d35CD7",
  RevisionManager: "0xb7c4b001C082d1cedbD93aF41F3d3B8687E52FBE",
  AgentWallet: "0xE3c1188c0FaABCcFbce0895d3137eBa15193348f",
  CovenantIdentity: "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf",
  CovenantEscrow: "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61",
  CovenantSettlement: "0x2950207C766D32aA17dA32072E21b8Dbb7C7f7aD",
  CovenantArbitration: "0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e",
  CovenantAttestation: "0xc05735483E687FeAa55A4969bd92bEEC29339921",
  CovenantGovernance: "0x6Fd03a63dF7534a65e0Fddf8854B5460152506F2",
  InsurancePool: "0x3D574639C9e45D4C72048E7955131B5af158b6d3",
};

export const POLYGON_ADDRESSES: ContractAddresses = {
  AgentRegistry: ZERO_ADDRESS,
  TaskEscrow: ZERO_ADDRESS,
  ReceiptVerifier: ZERO_ADDRESS,
  OpenTaskMarket: ZERO_ADDRESS,
  ParallelTaskBatch: ZERO_ADDRESS,
  AgentCollective: ZERO_ADDRESS,
  AgentInsurance: ZERO_ADDRESS,
  DisputeArbitration: ZERO_ADDRESS,
  Groth16VerifierCapability: ZERO_ADDRESS,
  CapabilityVerifier: ZERO_ADDRESS,
  Groth16VerifierReputation: ZERO_ADDRESS,
  ReputationVerifier: ZERO_ADDRESS,
  COVENANTRouter: ZERO_ADDRESS,
  LitProtocolIntegration: ZERO_ADDRESS,
  MultiTokenEscrow: ZERO_ADDRESS,
  AgentSmartWallet: ZERO_ADDRESS,
  CovenantPaymaster: ZERO_ADDRESS,
  TrainingMarketplace: ZERO_ADDRESS,
  GrantProgram: ZERO_ADDRESS,
  AutoVerifier: ZERO_ADDRESS,
  MultiPartyReview: ZERO_ADDRESS,
  ClientReputation: ZERO_ADDRESS,
  StakeSlashing: ZERO_ADDRESS,
  MilestoneVerification: ZERO_ADDRESS,
  RevisionManager: ZERO_ADDRESS,
  AgentWallet: ZERO_ADDRESS,
  CovenantIdentity: ZERO_ADDRESS,
  CovenantEscrow: ZERO_ADDRESS,
  CovenantSettlement: ZERO_ADDRESS,
  CovenantArbitration: ZERO_ADDRESS,
  CovenantAttestation: ZERO_ADDRESS,
  CovenantGovernance: ZERO_ADDRESS,
  InsurancePool: ZERO_ADDRESS,
};

export const ARBITRUM_ADDRESSES: ContractAddresses = {
  AgentRegistry: ZERO_ADDRESS,
  TaskEscrow: ZERO_ADDRESS,
  ReceiptVerifier: ZERO_ADDRESS,
  OpenTaskMarket: ZERO_ADDRESS,
  ParallelTaskBatch: ZERO_ADDRESS,
  AgentCollective: ZERO_ADDRESS,
  AgentInsurance: ZERO_ADDRESS,
  DisputeArbitration: ZERO_ADDRESS,
  Groth16VerifierCapability: ZERO_ADDRESS,
  CapabilityVerifier: ZERO_ADDRESS,
  Groth16VerifierReputation: ZERO_ADDRESS,
  ReputationVerifier: ZERO_ADDRESS,
  COVENANTRouter: ZERO_ADDRESS,
  LitProtocolIntegration: ZERO_ADDRESS,
  MultiTokenEscrow: ZERO_ADDRESS,
  AgentSmartWallet: ZERO_ADDRESS,
  CovenantPaymaster: ZERO_ADDRESS,
  TrainingMarketplace: ZERO_ADDRESS,
  GrantProgram: ZERO_ADDRESS,
  AutoVerifier: ZERO_ADDRESS,
  MultiPartyReview: ZERO_ADDRESS,
  ClientReputation: ZERO_ADDRESS,
  StakeSlashing: ZERO_ADDRESS,
  MilestoneVerification: ZERO_ADDRESS,
  RevisionManager: ZERO_ADDRESS,
  AgentWallet: ZERO_ADDRESS,
  CovenantIdentity: ZERO_ADDRESS,
  CovenantEscrow: ZERO_ADDRESS,
  CovenantSettlement: ZERO_ADDRESS,
  CovenantArbitration: ZERO_ADDRESS,
  CovenantAttestation: ZERO_ADDRESS,
  CovenantGovernance: ZERO_ADDRESS,
  InsurancePool: ZERO_ADDRESS,
};

export const BASE_MAINNET_ADDRESSES: ContractAddresses = {
  AgentRegistry: ZERO_ADDRESS,
  TaskEscrow: ZERO_ADDRESS,
  ReceiptVerifier: ZERO_ADDRESS,
  OpenTaskMarket: ZERO_ADDRESS,
  ParallelTaskBatch: ZERO_ADDRESS,
  AgentCollective: ZERO_ADDRESS,
  AgentInsurance: ZERO_ADDRESS,
  DisputeArbitration: ZERO_ADDRESS,
  Groth16VerifierCapability: ZERO_ADDRESS,
  CapabilityVerifier: ZERO_ADDRESS,
  Groth16VerifierReputation: ZERO_ADDRESS,
  ReputationVerifier: ZERO_ADDRESS,
  COVENANTRouter: ZERO_ADDRESS,
  LitProtocolIntegration: ZERO_ADDRESS,
  MultiTokenEscrow: ZERO_ADDRESS,
  AgentSmartWallet: ZERO_ADDRESS,
  CovenantPaymaster: ZERO_ADDRESS,
  TrainingMarketplace: ZERO_ADDRESS,
  GrantProgram: ZERO_ADDRESS,
  AutoVerifier: ZERO_ADDRESS,
  MultiPartyReview: ZERO_ADDRESS,
  ClientReputation: ZERO_ADDRESS,
  StakeSlashing: ZERO_ADDRESS,
  MilestoneVerification: ZERO_ADDRESS,
  RevisionManager: ZERO_ADDRESS,
  AgentWallet: ZERO_ADDRESS,
  CovenantIdentity: ZERO_ADDRESS,
  CovenantEscrow: ZERO_ADDRESS,
  CovenantSettlement: ZERO_ADDRESS,
  CovenantArbitration: ZERO_ADDRESS,
  CovenantAttestation: ZERO_ADDRESS,
  CovenantGovernance: ZERO_ADDRESS,
  InsurancePool: ZERO_ADDRESS,
};

export interface ChainConfig {
  name: string;
  addresses: ContractAddresses;
  rpcUrl: string;
  explorerUrl: string;
}

export const CHAIN_CONFIGS: Record<number, ChainConfig> = {
  84532: {
    name: "Base Sepolia",
    addresses: BASE_SEPOLIA_ADDRESSES,
    rpcUrl: "https://sepolia.base.org",
    explorerUrl: "https://sepolia.basescan.org",
  },
  8453: {
    name: "Base Mainnet",
    addresses: BASE_MAINNET_ADDRESSES,
    rpcUrl: "https://mainnet.base.org",
    explorerUrl: "https://basescan.org",
  },
  137: {
    name: "Polygon",
    addresses: POLYGON_ADDRESSES,
    rpcUrl: "https://polygon-rpc.com",
    explorerUrl: "https://polygonscan.com",
  },
  42161: {
    name: "Arbitrum One",
    addresses: ARBITRUM_ADDRESSES,
    rpcUrl: "https://arb1.arbitrum.io/rpc",
    explorerUrl: "https://arbiscan.io",
  },
};

// ============================================================================
// Submission attestation
// ============================================================================

export * from "./attestation.js";
