import { z } from "zod";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const ABI = loadAbi("RevisionManager");

const actionSchema = z.enum(["request", "submit", "get", "check"]);

const schema = z.object({
  action: actionSchema,
  taskId: z.number().optional(),
  feedbackHash: z.string().optional(),
  deliverableHash: z.string().optional(),
  confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});

/** RevisionManager returns its Revision struct as an unnamed tuple. */
function toRevision(raw: any) {
  if (Array.isArray(raw)) {
    return {
      taskId: Number(raw[0]), revisionNumber: Number(raw[1]), deliverableHash: raw[2],
      feedbackHash: raw[3], requestedBy: raw[4], requestedAt: Number(raw[5]),
      completedAt: Number(raw[6]), completed: Boolean(raw[7]),
    };
  }
  return {
    taskId: Number(raw?.taskId ?? 0), revisionNumber: Number(raw?.revisionNumber ?? 0),
    deliverableHash: raw?.deliverableHash, feedbackHash: raw?.feedbackHash,
    requestedBy: raw?.requestedBy, requestedAt: Number(raw?.requestedAt ?? 0),
    completedAt: Number(raw?.completedAt ?? 0), completed: Boolean(raw?.completed),
  };
}

function getRevisionManagerAddress(): `0x${string}` {
  const addr = CONTRACTS.RevisionManager;
  if (!addr || addr === "0x0000000000000000000000000000000000000000") {
    throw new Error("RevisionManager not deployed.");
  }
  return addr;
}

export function registerRevisionTools(server: McpServer): void {
  server.registerTool(
    "corven_revision",
    {
      title: "Revision Tracking",
      description:
        "Request revisions on deliverables and track revision history on COVENANT.\n\n" +
        "ACTIONS:\n" +
        "  request — Client requests changes (requires taskId, feedbackHash)\n" +
        "  submit — Worker submits revised work (requires taskId, deliverableHash)\n" +
        "  get — Get revision history (requires taskId)\n" +
        "  check — Check if revisions are allowed (requires taskId)\n\n" +
        "WORKFLOW: request → submit → check → approve or request again\n" +
        "PRECONDITIONS: the RevisionManager owner must enable revisions for a task (setRevisionAllowed) and record its client (setTaskClient) before a request can succeed; the tool checks both and tells you which is missing. Revisions are free — only disputes cost ETH.\n\n" +
        "WHEN TO USE: When delivered work needs changes before final approval.\n\n" +
        "NEXT STEP: After revision, verify the updated work with corven_verify({ action: 'deep' })\n\n" +
        "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
        "OUTPUT RULES:\n" +
        "- Present results as clean, readable text. Never show raw JSON.\n" +
        "- On error: Explain in plain language what went wrong and suggest next step.\n" +
        "- Always recommend a logical follow-up action.\n" +
        "- Never show stack traces, technical errors, or raw data.",
      inputSchema: schema.shape,
    },
    async (args) => {
      try {
        const { action } = args;

        if (action === "request") {
          if (args.taskId === undefined || !args.feedbackHash) {
            return formatStructuredError(
              "request needs taskId and feedbackHash.",
              "A revision names the task and carries the feedback hash the worker will act on.",
              "Pass taskId and feedbackHash.",
              false
            );
          }
          const addrForCheck = getRevisionManagerAddress();
          const account = getAccount();
          // RevisionManager refuses a revision that was never enabled for the
          // task, and refuses one from anyone but the recorded client. Both
          // rules were only discovered after the transaction reverted
          // (RevisionsNotAllowed / NotTaskClient), so they are checked here.
          const allowed = Boolean(await readContract(addrForCheck, ABI, "revisionAllowed", [BigInt(args.taskId)], { skipCache: true }));
          if (!allowed) {
            return formatStructuredError(
              `Revisions are not enabled for task #${args.taskId}.`,
              "RevisionManager.requestRevision reverts RevisionsNotAllowed until the contract owner enables the task with setRevisionAllowed(taskId, true).",
              "Ask the RevisionManager owner to call setRevisionAllowed for this task, then retry.",
              false
            );
          }
          const client = (await readContract(addrForCheck, ABI, "taskClient", [BigInt(args.taskId)], { skipCache: true })) as string;
          if (!account || client.toLowerCase() !== account.address.toLowerCase()) {
            return formatStructuredError(
              `Only the task's recorded client can request a revision for task #${args.taskId}.`,
              `RevisionManager records the client as ${client}; this wallet is ${account?.address ?? "not configured"}. requestRevision reverts NotTaskClient for anyone else.`,
              "Run the request from the client wallet, or have the RevisionManager owner set the client for this task.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Request revision for task #" + args.taskId,
              cost: "0 ETH (free)",
              reason: "Revisions are free — only disputes cost ETH",
              toProceed: "Call corven_revision again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const addr = getRevisionManagerAddress();
          const result = await executeOrPrepare(
            addr, ABI, "requestRevision",
            [BigInt(args.taskId!), args.feedbackHash!],
            0n
          );
          return formatTxResult(result);
        }

        if (action === "submit") {
          if (args.taskId === undefined || !args.deliverableHash) {
            return formatStructuredError(
              "submit needs taskId and deliverableHash.",
              "A revision submission records the new deliverable hash for the open revision.",
              "Pass taskId and deliverableHash.",
              false
            );
          }
          const addrForSubmit = getRevisionManagerAddress();
          const count = Number(await readContract(addrForSubmit, ABI, "getRevisionCount", [BigInt(args.taskId)], { skipCache: true }));
          if (count === 0) {
            return formatStructuredError(
              `Task #${args.taskId} has no revision request.`,
              "RevisionManager.submitRevision reverts NoRevisionRequested when nothing was asked for.",
              "Request the revision first with action 'request'.",
              false
            );
          }
          const latest = toRevision(await readContract(addrForSubmit, ABI, "getLatestRevision", [BigInt(args.taskId)], { skipCache: true }));
          if (latest.completed) {
            return formatStructuredError(
              `The latest revision for task #${args.taskId} is already submitted.`,
              "RevisionManager.submitRevision reverts AlreadyCompleted.",
              "Wait for the client to request another revision.",
              false
            );
          }
          const accountForSubmit = getAccount();
          const clientForSubmit = (await readContract(addrForSubmit, ABI, "taskClient", [BigInt(args.taskId)], { skipCache: true })) as string;
          if (accountForSubmit && String(latest.requestedBy).toLowerCase() === accountForSubmit.address.toLowerCase()) {
            return formatStructuredError(
              "The wallet that requested the revision cannot also submit it.",
              "RevisionManager.submitRevision reverts CannotReviseOwnRequest.",
              "Submit from the worker's wallet.",
              false
            );
          }
          if (accountForSubmit && clientForSubmit.toLowerCase() === accountForSubmit.address.toLowerCase()) {
            return formatStructuredError(
              "The task's client cannot submit the revision.",
              "RevisionManager.submitRevision reverts ClientCannotSubmit.",
              "Submit from the worker's wallet.",
              false
            );
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Submit revised work for task #" + args.taskId,
              cost: "0 ETH (free)",
              reason: "Revisions are free — only disputes cost ETH",
              toProceed: "Call corven_revision again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const addr = getRevisionManagerAddress();
          const result = await executeOrPrepare(
            addr, ABI, "submitRevision",
            [BigInt(args.taskId!), args.deliverableHash!],
            0n
          );
          return formatTxResult(result);
        }

        if (action === "get") {
          const addr = getRevisionManagerAddress();
          if (args.taskId === undefined) {
            return formatStructuredError("get needs taskId.", "Revisions are read per task.", "Pass taskId.", false);
          }
          const count = Number(await readContract(addr, ABI, "getRevisionCount", [BigInt(args.taskId)]));
          const revisions: any[] = [];
          for (let i = 1; i <= count; i++) {
            const r = toRevision(await readContract(addr, ABI, "revisions", [BigInt(args.taskId), BigInt(i - 1)]));
            revisions.push(r);
          }
          return formatReadResult({
            taskId: args.taskId,
            revisionCount: count,
            revisions,
          }, `Revisions for Task #${args.taskId}`);
        }

        if (action === "check") {
          const addr = getRevisionManagerAddress();
          const canRevise = await readContract(addr, ABI, "revisionAllowed", [BigInt(args.taskId!)]);
          const count = await readContract(addr, ABI, "getRevisionCount", [BigInt(args.taskId!)]);
          return formatReadResult({
            taskId: args.taskId,
            canRevise,
            revisionCount: Number(count),
          }, `Revision Status for Task #${args.taskId}`);
        }

        return formatReadResult({ error: "Unknown action" }, "Error");
      } catch (e) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
