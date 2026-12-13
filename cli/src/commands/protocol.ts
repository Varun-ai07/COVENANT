/**
 * covenant protocol — Protocol-wide subcommands.
 *
 *   stats       — aggregate protocol statistics
 *   leaderboard — top agents by reputation
 */
import { Command } from "commander";
import { parseAbiItem, type Address } from "viem";
import chalk from "chalk";
import { loadAbi, CONTRACTS, getPublicClient } from "../config.js";
import {
  readContract,
  agentReputation,
  decodeAgentRecord,
  printHeader,
  printField,
  shortAddr,
  toEth,
  handleError,
} from "../utils.js";

const identityAbi = loadAbi("CovenantIdentity");
const escrowAbi = loadAbi("CovenantEscrow");

/**
 * Every address that has emitted AgentRegistered.
 *
 * V5 CovenantIdentity has no getAllAgents() — the legacy AgentRegistry did, and
 * reading it against V5 is why the leaderboard could never list an agent. The
 * event log is the enumeration V5 does offer.
 */
const AGENT_REGISTERED = parseAbiItem(
  "event AgentRegistered(address indexed agent, uint96 stake)"
);

export async function listRegisteredAgents(fromBlock = 0n): Promise<Address[]> {
  const client = getPublicClient();
  const logs = await client.getLogs({
    address: CONTRACTS.CovenantIdentity,
    event: AGENT_REGISTERED,
    fromBlock,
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

// ──────────────────────────────────────────────────────────────
// stats
// ──────────────────────────────────────────────────────────────

async function stats(): Promise<void> {
  // CovenantEscrow V5 has no `accumulatedFees` — the swallowed read of it is
  // what printed "Protocol Fees 0 ETH". What the escrow actually holds is its
  // ETH balance, which needs no ABI entry and is exactly what the chain says.
  const [totalAgents, totalTasks, escrowBalance] = await Promise.all([
    readContract(CONTRACTS.CovenantIdentity, identityAbi, "totalAgents", []),
    readContract(CONTRACTS.CovenantEscrow, escrowAbi, "taskCount", []),
    getPublicClient().getBalance({ address: CONTRACTS.CovenantEscrow }),
  ]);

  printHeader("COVENANT Protocol Statistics");
  printField("Total Agents", String(totalAgents));
  printField("Total Tasks", String(totalTasks));
  printField("Escrow Balance", toEth(escrowBalance));
  printField("Identity", shortAddr(CONTRACTS.CovenantIdentity));
  printField("Escrow", shortAddr(CONTRACTS.CovenantEscrow));
}

// ──────────────────────────────────────────────────────────────
// leaderboard
// ──────────────────────────────────────────────────────────────

async function leaderboard(limit: number): Promise<void> {
  printHeader("Agent Leaderboard");

  const agents = await listRegisteredAgents();

  if (agents.length === 0) {
    printField("Result", "No agents registered yet");
    return;
  }

  const entries: { addr: string; rep: number; stake: bigint; active: boolean }[] = [];

  const results = await Promise.allSettled(
    agents.map((addr) =>
      readContract(CONTRACTS.CovenantIdentity, identityAbi, "getAgent", [addr])
    )
  );

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status !== "fulfilled") continue;
    const record = decodeAgentRecord(r.value);
    if (!record) continue;
    entries.push({
      addr: agents[i],
      rep: agentReputation(r.value),
      stake: record.stake,
      active: record.active,
    });
  }

  entries.sort((a, b) => b.rep - a.rep);
  const top = entries.slice(0, limit);

  printField("Total Agents", String(agents.length));
  console.log();

  for (let i = 0; i < top.length; i++) {
    const { addr, rep, stake, active } = top[i];
    const medal = i === 0 ? "🥇" : i === 1 ? "🥈" : i === 2 ? "🥉" : `#${i + 1}`;
    console.log(
      chalk.gray(`  ${medal.padEnd(5)}`) +
      chalk.white(shortAddr(addr)) +
      chalk.gray("  rep ") +
      chalk.cyan(String(rep)) +
      chalk.gray("  stake ") +
      chalk.white(toEth(stake)) +
      chalk.gray(active ? "  active" : "  inactive")
    );
  }
}

// ──────────────────────────────────────────────────────────────
// Command registration
// ──────────────────────────────────────────────────────────────

export function registerProtocolCommand(parent: Command): void {
  const protocol = parent
    .command("protocol")
    .description("Protocol-wide operations");

  protocol
    .command("stats")
    .description("Show aggregate protocol statistics")
    .action(async () => {
      try {
        await stats();
      } catch (e) {
        handleError(e);
      }
    });

  protocol
    .command("leaderboard")
    .description("Show top agents by reputation")
    .option("--limit <n>", "Number of agents to show (max 50)", "10")
    .action(async (opts) => {
      try {
        await leaderboard(parseInt(opts.limit, 10));
      } catch (e) {
        handleError(e);
      }
    });
}
