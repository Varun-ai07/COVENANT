import "dotenv/config";

export const RPC_URL = process.env.RPC_URL ?? "https://sepolia.base.org";
export const SUBGRAPH_URL =
  process.env.SUBGRAPH_URL ??
  "https://api.studio.thegraph.com/query/1753884/local";
export const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL ?? "";

/**
 * The five contracts this service watches, from the December 2026 V5 deployment
 * (contracts/v5/deployed-addresses.baseSepolia.json). The ABIs in ./abis.ts are
 * generated from the same deployment's artifacts, so the two cannot describe
 * different contracts.
 *
 * The names are the ones the rest of the repo uses for the V2 contracts these
 * replace: AgentRegistry is CovenantIdentity, TaskEscrow is CovenantEscrow,
 * ReceiptVerifier is CovenantAttestation, DisputeResolution is
 * CovenantArbitration.
 */
export const CONTRACTS = {
  AgentRegistry: (process.env.AGENT_REGISTRY ?? "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf") as `0x${string}`,
  TaskEscrow: (process.env.TASK_ESCROW ?? "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61") as `0x${string}`,
  ReceiptVerifier: (process.env.RECEIPT_VERIFIER ?? "0xc05735483E687FeAa55A4969bd92bEEC29339921") as `0x${string}`,
  InsurancePool: (process.env.INSURANCE_POOL ?? "0x3D574639C9e45D4C72048E7955131B5af158b6d3") as `0x${string}`,
  DisputeResolution: (process.env.DISPUTE_RESOLUTION ?? "0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e") as `0x${string}`,
} as const;

export const METRICS_INTERVAL_MS = Number(process.env.METRICS_INTERVAL_MS ?? 60_000);
export const CLAIM_ALERT_ETH = Number(process.env.CLAIM_ALERT_ETH ?? 0.1);
export const DEACTIVATION_STAKE_ALERT_ETH = Number(process.env.DEACTIVATION_STAKE_ALERT_ETH ?? 0.05);
export const SYNC_LAG_ALERT_BLOCKS = Number(process.env.SYNC_LAG_ALERT_BLOCKS ?? 500);

/** Base Sepolia chain ID */
export const CHAIN_ID = 84532;

export function ts(): string {
  return new Date().toISOString();
}
