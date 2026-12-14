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
  AgentRegistry: "0x0003072b15d2c299d46bC5FfE7785E803895E614",
  TaskEscrow: "0x787a26f68536A53D9DB5De63a79Ef21ACA24F71C",
  ReceiptVerifier: "0xEb81ba101a4AE738F8a7eB1d8E636DaD8A96832a",
  OpenTaskMarket: "0xF163007a42f00dB4D1296186A9BD07B28fe2a4a7",
  ParallelTaskBatch: "0xaE8C7897ED19A38B416b7B32E58F820d8D5Cd5D8",
  AgentCollective: "0xfc5E4f36e7477F744D1d99dEf13caC02e1C0f9cE",
  AgentInsurance: "0x5Cf2268d2b199bB55171F9191e2b9138e60a4EF8",
  DisputeArbitration: "0x3e3Eaf5309E1cf952EB92a4d4285880EB5f7480c",
  Groth16VerifierCapability: "0xd7108ed5C8577B30f6FC024319ebE8B380DaAb85",
  CapabilityVerifier: "0x628CB2cA13f6FeAc48e0f24f45C3AF2Dbb1c02Fb",
  Groth16VerifierReputation: "0xbe6AfBa53E06099410d78d56A75b689dfCa6532F",
  ReputationVerifier: "0x3a5141b2dD161d7791B681AE10330F30959300ee",
  COVENANTRouter: "0xD139a54CcE4d34ebD893E47d8bFA4fcA14f6d022",
  LitProtocolIntegration: "0x9322B12111699Dd05DD3d0c5D8D08b764051A89f",
  MultiTokenEscrow: "0x1930240Ab0c6D6a2d42733a4715067F355761DC1",
  AgentSmartWallet: "0x3c857aADAcFb62F94F121813000E072E788f4d21",
  CovenantPaymaster: "0xd1C5265eF0Cb20c2bBE697d296bAF924754A5fd1",
  TrainingMarketplace: "0x9A34ea8a30eD68c18b4Eb51B80916B90a7118f3D",
  GrantProgram: "0xE6ce269829E6c33A9038e055De026A804C5c464A",
  AutoVerifier: "0xad7A6453447d720b715E106F2e331fAcfb4B21d1",
  MultiPartyReview: "0x8B1D433D1f744004c7E375e07143869FeA4482F1",
  ClientReputation: "0x4de4694b5a509081949BA599e8AB9Fa9784188d9",
  StakeSlashing: "0x3b56AB51e2D34d403aaB3D3F89c3Cee57DFFD946",
  MilestoneVerification: "0x2aC422503988556645e7923E9CBCb2DB68d35CD7",
  RevisionManager: "0xAEB709652712307092FE10Ffa0a58a0850b82Ad8",
  AgentWallet: "0xE3c1188c0FaABCcFbce0895d3137eBa15193348f",
  CovenantIdentity: "0xFa1bFd34290bf12A2F09Ea24Cda05E71cc79c1fF",
  CovenantEscrow: "0x130e2027eB57C427Bf63E2B06d35B10CB20C4b77",
  CovenantSettlement: "0x61124E9aDAd3167ED1DB644a901a5838c8725251",
  CovenantArbitration: "0x4e7abC16c7f8bB65501bb451073a969345611D1d",
  CovenantAttestation: "0x945d1576B71fA332e16B5a5fBD6Ca661B4DD1b8D",
  CovenantGovernance: "0x128A14cf46D3a34c963AcF85a6EdEf6aF7A25342",
  InsurancePool: "0x7855E3BDf7d5FdCa33fF911E8B4B034263214371",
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
