/**
 * corven_match — Smart Worker Matching MCP Tool
 *
 * Multi-factor scoring over the V5 on-chain agent record.
 */
import { z } from "zod";
import { formatEther, isAddress, type Address } from "viem";
import { formatReadResult } from "../handlers/transactions.js";
import { parseContractError, formatStructuredError } from "../lib/formatResponse.js";
import {
  listRegisteredAgents,
  readAgent,
  heldCapabilities,
  type OnChainAgent,
} from "../lib/agent-directory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

// Scoring weights and helpers live in ../lib/match-score.ts so they can be unit
// tested without loading the chain client.
import {
  capabilityMatchScore,
  reputationScore,
  computeV5MatchScore,
} from "../lib/match-score.js";

// ─── Input Schemas ───────────────────────────────────────────

const findSchema = z.object({
  minReputation: z.number().int().min(0).max(1000).optional().describe("Minimum reputation filter"),
  limit: z.number().int().min(1).max(50).optional().default(5).describe("Max results (1-50)"),
});

const matchSchema = z.object({
  workerAddress: z.string().describe("Worker address to match against"),
  capabilities: z.array(z.string()).min(1).describe("Required capabilities for the task"),
});

interface ScoredAgent {
  address: Address;
  reputation: number;
  stakeEth: string;
  active: boolean;
  registeredAt: number;
  capabilities: Record<string, boolean>;
  score: number;
  scoreBreakdown: {
    capabilityMatch: number;
    stakeCompetitiveness: number;
    reputation: number;
  };
}

function scoreAgent(
  agent: OnChainAgent,
  caps: Record<string, boolean>,
  maxStakeWei: bigint
): ScoredAgent {
  const tags = Object.keys(caps);
  const held = tags.filter((t) => caps[t]);
  const capScore = capabilityMatchScore(held, tags);
  const stakeScore =
    maxStakeWei === 0n ? 0 : Number((agent.stake * 10000n) / maxStakeWei) / 10000;
  const repScore = reputationScore(agent.reputation);

  const total = computeV5MatchScore({
    capabilityMatch: capScore,
    stakeCompetitiveness: stakeScore,
    reputation: repScore,
  });

  return {
    address: agent.address,
    reputation: agent.reputation,
    stakeEth: formatEther(agent.stake),
    active: agent.active,
    registeredAt: agent.registeredAt,
    capabilities: caps,
    score: Math.round(total * 10000) / 10000,
    scoreBreakdown: {
      capabilityMatch: Math.round(capScore * 10000) / 10000,
      stakeCompetitiveness: Math.round(stakeScore * 10000) / 10000,
      reputation: Math.round(repScore * 10000) / 10000,
    },
  };
}

// ─── Tool Registration ───────────────────────────────────────

export function registerMatchTools(server: McpServer): void {
  // ──────────────────────────────────────────────────────────
  // corven_match — action: find
  // ──────────────────────────────────────────────────────────
  server.registerTool(
    "corven_match",
    {
      title: "Smart Worker Matching",
      description:
        "Find the best workers for your task using multi-factor scoring, read from CovenantIdentity on chain.\n\n" +
        "ACTIONS:\n" +
        "  find  — Enumerate registered agents from the AgentRegistered event log and rank them by capability grants, stake and reputation.\n" +
        "  match — Score one worker address against your requirements.\n\n" +
        "SCORING: capability grants (30%) + stake (15%) + reputation (55%). These are the fields V5 CovenantIdentity actually stores; capabilities are checked with hasCapability(keccak256(tag)).\n" +
        "WORKFLOW: corven_match find → corven_agent (inspect top candidates) → corven_task (create).\n" +
        "WHEN TO USE: Before creating a task to find the optimal worker. Free read-only call, no gas cost.\n\n" +
        "NEXT STEP: Inspect top candidates with corven_agent({ action: 'get' }), then create a task.\n\n" +
        "OUTPUT RULES:\n" +
        "- Present results as clean, readable text. Never show raw JSON.\n" +
        "- On error: Explain in plain language what went wrong and suggest next step.\n" +
        "- Always recommend a logical follow-up action.\n" +
        "- Never show stack traces, technical errors, or raw data.",
      inputSchema: {
        action: z.enum(["find", "match"]).describe("Matching action"),
        capabilities: z.array(z.string()).describe("Required capability tags (e.g. ['python', 'data-analysis'])"),
        minReputation: z.number().optional().describe("Minimum reputation filter (0-1000)"),
        limit: z.number().optional().describe("Max results for find (1-50, default 5)"),
        workerAddress: z.string().optional().describe("Worker address to evaluate (for match)"),
      },
    },
    async (params) => {
      try {
        const { action } = params as { action: string };

        switch (action) {
          case "find": {
            const parsed = findSchema.safeParse({
              minReputation: params.minReputation,
              limit: params.limit,
            });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for find.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide minReputation as 0-1000, limit as 1-50.",
                true
              );
            }
            const { minReputation: minRep, limit: maxResults } = parsed.data;
            const reqCaps = params.capabilities || [];

            // On-chain only: who registered (event log), then each record.
            const addresses = await listRegisteredAgents();
            if (addresses.length === 0) {
              return formatReadResult(
                {
                  count: 0,
                  matches: [],
                  query: { capabilities: reqCaps, minReputation: minRep },
                  note: "No AgentRegistered events on this chain yet.",
                },
                "Worker Match — 0 candidates"
              );
            }

            const agents: OnChainAgent[] = [];
            for (const addr of addresses) {
              const agent = await readAgent(addr);
              if (!agent) continue;
              if (minRep !== undefined && agent.reputation < minRep) continue;
              agents.push(agent);
            }

            const maxStake = agents.reduce(
              (max, a) => (a.stake > max ? a.stake : max),
              0n
            );

            const scored: ScoredAgent[] = [];
            for (const agent of agents) {
              const caps = await heldCapabilities(agent.address, reqCaps);
              scored.push(scoreAgent(agent, caps, maxStake));
            }

            const matches = scored
              .filter((m) => m.score > 0)
              .sort((a, b) => b.score - a.score)
              .slice(0, maxResults);

            return formatReadResult(
              {
                count: matches.length,
                matches: matches.map((m) => ({
                  address: m.address,
                  reputation: m.reputation,
                  stakeEth: m.stakeEth,
                  active: m.active,
                  capabilities: m.capabilities,
                  score: m.score,
                  scoreBreakdown: m.scoreBreakdown,
                })),
                query: { capabilities: reqCaps, minReputation: minRep },
                source: "CovenantIdentity (on chain)",
              },
              `Worker Match — ${matches.length} candidates`
            );
          }

          case "match": {
            const parsed = matchSchema.safeParse({
              workerAddress: params.workerAddress,
              capabilities: params.capabilities,
            });
            if (!parsed.success) {
              return formatStructuredError(
                "Invalid input for match.",
                parsed.error.issues.map((e) => e.message).join("; "),
                "Provide workerAddress and capabilities.",
                true
              );
            }
            const { workerAddress, capabilities: reqCaps } = parsed.data;

            if (!isAddress(workerAddress)) {
              return formatStructuredError(
                "Invalid worker address.",
                `${workerAddress} is not a 20-byte hex address`,
                "Pass a full 0x... address.",
                true
              );
            }

            const agent = await readAgent(workerAddress as Address);
            if (!agent) {
              return formatStructuredError(
                "Agent not found.",
                `No agent registered at ${workerAddress}`,
                "Verify the address or use corven_match find to discover agents.",
                false
              );
            }

            const caps = await heldCapabilities(agent.address, reqCaps);
            const scored = scoreAgent(agent, caps, agent.stake);

            return formatReadResult(
              {
                address: scored.address,
                reputation: scored.reputation,
                stakeEth: scored.stakeEth,
                active: scored.active,
                registeredAt: scored.registeredAt,
                capabilities: scored.capabilities,
                score: scored.score,
                scoreBreakdown: scored.scoreBreakdown,
                source: "CovenantIdentity (on chain)",
              },
              `Match score for ${workerAddress}: ${scored.score}`
            );
          }

          default:
            return formatStructuredError(
              `Unknown action: ${action}`,
              "Valid actions: find, match",
              "Pass action as 'find' or 'match'.",
              true
            );
        }
      } catch (e: unknown) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
