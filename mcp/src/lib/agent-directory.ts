/**
 * On-chain agent directory for V5 CovenantIdentity.
 *
 * V5 has no getAllAgents(): the registry keeps `totalAgents` and a per-address
 * `getAgent`, and the only way to enumerate who registered is the
 * AgentRegistered event log. Anything that needs "all agents" (matching,
 * leaderboards) has to read those logs, then ask the contract about each
 * address. Reading a local JSON store instead produced candidates that were
 * never on chain and scores built from fields V5 does not have.
 */
import { parseAbiItem, keccak256, toBytes, type Address } from "viem";
import { CONTRACTS, getPublicClient, loadAbi } from "../config.js";
import { readContract } from "../handlers/wallet.js";

const IDENTITY_ABI = loadAbi("AgentRegistry");

export const AGENT_REGISTERED_EVENT = parseAbiItem(
  "event AgentRegistered(address indexed agent, uint96 stake)"
);

/** The agent record as CovenantIdentity stores it (7 fields, in this order). */
export interface OnChainAgent {
  address: Address;
  owner: Address;
  stake: bigint;
  reputation: number;
  registeredAt: number;
  lastActivity: number;
  active: boolean;
  metadataRoot: string;
}

/**
 * Every address that has ever emitted AgentRegistered.
 *
 * `fromBlock` defaults to COVENANT_AGENT_FROM_BLOCK, then block 0. A public RPC
 * may refuse a range that wide; the error is returned to the caller instead of
 * being turned into an empty list, because "no agents" and "could not read the
 * chain" mean very different things to whoever asked.
 */
export async function listRegisteredAgents(fromBlock?: bigint): Promise<Address[]> {
  const client = getPublicClient();
  const configured = process.env.COVENANT_AGENT_FROM_BLOCK;
  const start =
    fromBlock ??
    (configured !== undefined && configured !== ""
      ? BigInt(configured)
      : 0n);

  const logs = await client.getLogs({
    address: CONTRACTS.AgentRegistry,
    event: AGENT_REGISTERED_EVENT,
    fromBlock: start,
    toBlock: "latest",
  });

  const seen = new Set<string>();
  const addresses: Address[] = [];
  for (const log of logs) {
    const agent = (log.args as { agent?: Address }).agent;
    if (!agent) continue;
    const key = agent.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    addresses.push(agent);
  }
  return addresses;
}

/** Read one V5 agent record, decoded by field name. */
export async function readAgent(address: Address): Promise<OnChainAgent | null> {
  const raw = (await readContract(
    CONTRACTS.AgentRegistry,
    IDENTITY_ABI,
    "getAgent",
    [address],
    { skipCache: true }
  )) as Record<string, unknown>;

  const owner = (raw.owner ?? raw[0]) as Address | undefined;
  if (!owner || owner === "0x0000000000000000000000000000000000000000") return null;

  return {
    address,
    owner,
    stake: BigInt((raw.stake ?? raw[1] ?? 0) as bigint),
    reputation: Number(raw.reputation ?? raw[2] ?? 0),
    registeredAt: Number(raw.registeredAt ?? raw[3] ?? 0),
    lastActivity: Number(raw.lastActivity ?? raw[4] ?? 0),
    active: Boolean(raw.active ?? raw[5]),
    metadataRoot: String(raw.metadataRoot ?? raw[6] ?? ""),
  };
}

/**
 * Which of these capability tags the agent holds.
 *
 * V5 stores capabilities as hashed records (`getCapability` / `hasCapability`),
 * so the tag is hashed the same way the contract expects: keccak256 of the
 * UTF-8 tag.
 */
export async function heldCapabilities(
  address: Address,
  tags: string[]
): Promise<Record<string, boolean>> {
  const out: Record<string, boolean> = {};
  for (const tag of tags) {
    const hash = keccak256(toBytes(tag));
    try {
      out[tag] = (await readContract(
        CONTRACTS.AgentRegistry,
        IDENTITY_ABI,
        "hasCapability",
        [address, hash],
        { skipCache: true }
      )) as boolean;
    } catch {
      out[tag] = false;
    }
  }
  return out;
}
