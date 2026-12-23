import { z } from "zod";
import { formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError } from "../lib/formatResponse.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const BOUNTY_NOT_AVAILABLE = {
  info: "Bounty system is not yet available on V5 contracts",
  reason: "No bounty contract has been deployed in the V5 protocol. Bounty features will be added in a future release.",
  workaround: "Use corven_task to create tasks with direct payments instead.",
};

export function registerBountyTools(server: McpServer): void {
  server.registerTool(
    "corven_bounty",
    {
      title: "Bounty Board",
      description:
        "Bounty board. Not available on V5: the bounty system is not deployed, so every action below returns the same BOUNTY_NOT_AVAILABLE result and none of them posts, claims, selects or pays anything. The tool is kept so the name still resolves.\n\n" +
        "ACTIONS (each one returns BOUNTY_NOT_AVAILABLE, whatever is passed):\n" +
        "  post — Not available: would post a bounty with a title, description, reward and deadline.\n" +
        "  claim — Not available: would submit work to claim a bounty.\n" +
        "  winner — Not available: would select the winning submission.\n" +
        "  list — Not available: would list open bounties.\n" +
        "  get — Not available: would read one bounty by id.\n\n" +
        "WHEN TO USE: Not today. To pay a worker for work on V5, use corven_task.\n\n" +
        "NEXT STEP: Create the task with corven_task({ action: 'create', worker, payment, descriptionHash }), then fund it.\n\n" +
        "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
        "OUTPUT RULES:\n" +
        "- Present results as clean, readable text. Never show raw JSON.\n" +
        "- On error: Explain in plain language what went wrong and suggest next step.\n" +
        "- Always recommend a logical follow-up action.\n" +
        "- Never show stack traces, technical errors, or raw data.",
      inputSchema: {
        action: z.enum(["post", "claim", "winner", "list", "get"]).describe("Bounty action"),
        title: z.string().optional(),
        description: z.string().optional(),
        reward: z.string().optional(),
        deadline: z.number().optional(),
        bountyId: z.number().optional(),
        deliverableHash: z.string().optional(),
        winnerAddress: z.string().optional(),
        confirm: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        return formatReadResult(BOUNTY_NOT_AVAILABLE, "Bounty System — Not Yet Available");
      } catch (e) {
        const parsed = { error: "Unknown error", cause: "", fix: "", retryable: false };
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
