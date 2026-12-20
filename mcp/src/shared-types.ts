/**
 * Inlined shared types from @covenant/shared-types.
 * Kept local so the MCP package is self-contained when published to npm.
 */
import type { Address, Chain, PublicClient, WalletClient } from "viem";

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

export const PRIORITY_LEVEL = {
  0: "Low",
  1: "Medium",
  2: "High",
  3: "Urgent",
} as const;

export const RECEIPT_TYPE = {
  0: "TaskCompleted",
  1: "AgentVerified",
  2: "DisputeResolved",
  3: "InsuranceClaimed",
  4: "MilestoneReached",
  5: "ReputationUpdated",
} as const;

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as Address;

export interface ContractAddresses {
  // V5 Core
  CovenantIdentity: Address;
  CovenantEscrow: Address;
  CovenantSettlement: Address;
  CovenantArbitration: Address;
  CovenantAttestation: Address;
  CovenantGovernance: Address;
  // V5 Extensions
  ParallelTaskBatch: Address;
  AgentCollective: Address;
  MultiTokenEscrow: Address;
  COVENANTRouter: Address;
  TrainingMarketplace: Address;
  GrantProgram: Address;
  InsurancePool: Address;
  RevisionManager: Address;
  // Legacy V1 (still deployed, MCP tools may reference)
  AgentRegistry: Address;
  TaskEscrow: Address;
  ReceiptVerifier: Address;
  DisputeArbitration: Address;
  AgentInsurance: Address;
  AgentWallet: Address;
  CapabilityVerifier: Address;
  ReputationVerifier: Address;
  LitProtocolIntegration: Address;
  Groth16VerifierCapability: Address;
  Groth16VerifierReputation: Address;
  OpenTaskMarket: Address;
  AgentSmartWallet: Address;
  CovenantPaymaster: Address;
  AutoVerifier: Address;
  MultiPartyReview: Address;
  ClientReputation: Address;
  StakeSlashing: Address;
  MilestoneVerification: Address;
}

export const BASE_SEPOLIA_ADDRESSES: ContractAddresses = {
  // V5 Core (NEW)
  CovenantIdentity: "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf",
  CovenantEscrow: "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61",
  CovenantSettlement: "0x2950207C766D32aA17dA32072E21b8Dbb7C7f7aD",
  CovenantArbitration: "0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e",
  CovenantAttestation: "0xc05735483E687FeAa55A4969bd92bEEC29339921",
  CovenantGovernance: "0x6Fd03a63dF7534a65e0Fddf8854B5460152506F2",
  // V5 Extensions (NEW)
  ParallelTaskBatch: "0x24C038325e00A0A4b3798C5cC42fB0b24899ffA1",
  AgentCollective: "0x2F23aC943379C48D9195c0168B7d5f229a2aCEC4",
  MultiTokenEscrow: "0x4E513ca07639eB97196cBd68bca2C2d779938473",
  COVENANTRouter: "0xD139a54CcE4d34ebD893E47d8bFA4fcA14f6d022",
  TrainingMarketplace: "0xBA38Ee1b7132aC7A5F120F9c0D0b7316bCB0D988",
  GrantProgram: "0xC3fA6e58D951Bb170E124009B3b6513468DC87de",
  InsurancePool: "0x3D574639C9e45D4C72048E7955131B5af158b6d3",
  RevisionManager: "0xb7c4b001C082d1cedbD93aF41F3d3B8687E52FBE",
  // Legacy V1 (still deployed)
  AgentRegistry: "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf",
  TaskEscrow: "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61",
  ReceiptVerifier: "0x2950207C766D32aA17dA32072E21b8Dbb7C7f7aD",
  DisputeArbitration: "0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e",
  AgentInsurance: "0x3D574639C9e45D4C72048E7955131B5af158b6d3",
  AgentWallet: "0xE3c1188c0FaABCcFbce0895d3137eBa15193348f",
  CapabilityVerifier: "0x628CB2cA13f6FeAc48e0f24f45C3AF2Dbb1c02Fb",
  ReputationVerifier: "0x3a5141b2dD161d7791B681AE10330F30959300ee",
  LitProtocolIntegration: "0x9322B12111699Dd05DD3d0c5D8D08b764051A89f",
  Groth16VerifierCapability: "0xd7108ed5C8577B30f6FC024319ebE8B380DaAb85",
  Groth16VerifierReputation: "0xbe6AfBa53E06099410d78d56A75b689dfCa6532F",
  OpenTaskMarket: "0xF163007a42f00dB4D1296186A9BD07B28fe2a4a7",
  AgentSmartWallet: "0x3c857aADAcFb62F94F121813000E072E788f4d21",
  CovenantPaymaster: "0xd1C5265eF0Cb20c2bBE697d296bAF924754A5fd1",
  AutoVerifier: "0x23f135467fBe0F9f869F0Bf0B30eaaB87a9ec3A7",
  MultiPartyReview: "0x482c435b4Ae3687089A49F9b1FE532FA019e3304",
  ClientReputation: "0x32f84FE07466DdE497b941a02C18E3571f5570f8",
  StakeSlashing: "0xC9BfA9FDcd0b6f1A8B99a29Fc72C0423D6015Be1",
  MilestoneVerification: "0x3Ab1d5f3317e28fFBa607019b4E0AC9243851DF6",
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
    addresses: {
      ...Object.fromEntries(
        Object.keys(BASE_SEPOLIA_ADDRESSES).map((k) => [k, ZERO_ADDRESS])
      ),
    } as unknown as ContractAddresses,
    rpcUrl: "https://mainnet.base.org",
    explorerUrl: "https://basescan.org",
  },
  137: {
    name: "Polygon",
    addresses: {
      ...Object.fromEntries(
        Object.keys(BASE_SEPOLIA_ADDRESSES).map((k) => [k, ZERO_ADDRESS])
      ),
    } as unknown as ContractAddresses,
    rpcUrl: "https://polygon-rpc.com",
    explorerUrl: "https://polygonscan.com",
  },
  42161: {
    name: "Arbitrum One",
    addresses: {
      ...Object.fromEntries(
        Object.keys(BASE_SEPOLIA_ADDRESSES).map((k) => [k, ZERO_ADDRESS])
      ),
    } as unknown as ContractAddresses,
    rpcUrl: "https://arb1.arbitrum.io/rpc",
    explorerUrl: "https://arbiscan.io",
  },
};

// ============================================================================
// SDK Types (inlined for self-containment)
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

export interface TaskData {
  taskId: bigint;
  client: Address;
  worker: Address;
  payment: bigint;
  deadline: bigint;
  descriptionHash: string;
  deliverableHash: string;
  status: string;
  createdAt: bigint;
  completedAt: bigint;
  protocolFee: bigint;
  totalValue: bigint;
}

export interface ContractAddresses {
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
  CovenantIdentity: Address;
  CovenantEscrow: Address;
  CovenantSettlement: Address;
  CovenantArbitration: Address;
  CovenantAttestation: Address;
  CovenantGovernance: Address;
  InsurancePool: Address;
}

export interface CovenantConfig {
  chainId: number;
  /** Chain the configured RPC serves. Used until the RPC reports its own id. */
  chain?: Chain;
  /** RPC endpoint, so a chain object can be built for an id we do not know. */
  rpcUrl?: string;
  publicClient: PublicClient;
  walletClient?: WalletClient;
  contractAddresses?: Partial<ContractAddresses>;
}

export interface ReceiptData {
  receiptId: string;
  issuer: string;
  counterparty: string;
  interactionType: string;
  dataHash: string;
  timestamp: bigint;
  blockNumber: bigint;
  isValid: boolean;
}

export interface BidData {
  taskId: bigint;
  bidder: Address;
  price: bigint;
  timeEstimate: bigint;
  proposalHash: string;
  bidAt: bigint;
  isSelected: boolean;
}

export interface CollectiveData {
  collectiveId: bigint;
  creator: Address;
  members: Address[];
  contributions: bigint[];
  totalFunded: bigint;
  selectedWorker: Address;
  taskId: bigint;
  status: string;
  createdAt: bigint;
}

export type TaskStatus = "Open" | "Created" | "Funded" | "InProgress" | "Submitted" | "Completed" | "Disputed" | "Failed" | "Cancelled";

export type WalletMode = "autonomous" | "prepare-only";
