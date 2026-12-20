/**
 * corven_attest — Receipts and attestations via CovenantAttestation contract
 */
import { z } from "zod";
import { keccak256, toBytes, type Address } from "viem";
import { loadAbi, CONTRACTS, getAccount, getPublicClient } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const ATTESTATION_ABI = loadAbi("CovenantAttestation");
const ATTESTATION_ADDRESS = CONTRACTS.CovenantAttestation as Address;

const SCHEMA_HASH = keccak256(toBytes("COVENANT_TASK_COMPLETION"));

const actionSchema = z.enum([
  "create", "verify", "batch", "get", "issuer_register", "schema_register",
]);

const schema = z.object({
  action: actionSchema,
  issuer: z.string().optional(),
  counterparty: z.string().optional(),
  interactionType: z.union([z.number(), z.string()]).optional(),
  dataHash: z.string().optional(),
  receiptId: z.string().optional(),
  address: z.string().optional(),
  subjects: z.array(z.string()).optional(),
  dataHashes: z.array(z.string()).optional(),
  expiresAt: z.number().optional(),
  issuerAddress: z.string().optional().describe("issuer_register: the address allowed to issue attestations (default: this wallet)"),
  issuerName: z.string().optional().describe("issuer_register: a human label for the issuer"),
  schemaHash: z.string().optional().describe("schema_register: the schema to register (default: COVENANT_TASK_COMPLETION)"),
  schemaName: z.string().optional().describe("schema_register: a human label for the schema"),
  confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});

function parseReceiptId(input: string): `0x${string}` {
  if (input.startsWith("0x") && input.length === 66) return input as `0x${string}`;
  return keccak256(toBytes(input)) as `0x${string}`;
}

/**
 * The two rules CovenantAttestation checks before it will store an attestation:
 * the caller must be a registered issuer, and the schema must be registered.
 * Both used to surface as a bare revert after a transaction.
 */
async function attestPrecondition(): Promise<{ content: Array<{ type: "text"; text: string }>; isError: true } | null> {
  const account = getAccount();
  if (!account) {
    return formatStructuredError("No private key configured.", "Issuing an attestation needs a wallet.", "Set up a wallet to perform write operations.", false) as any;
  }
  const isIssuer = Boolean(
    await readContract(ATTESTATION_ADDRESS, ATTESTATION_ABI, "isIssuer", [account.address as Address], { skipCache: true })
  );
  if (!isIssuer) {
    return formatStructuredError(
      "This wallet is not a registered attestation issuer.",
      `CovenantAttestation.attest reverts NotAuthorizedIssuer unless isIssuer[msg.sender] is true; ${account.address} is not registered.`,
      "Register it with corven_attest({ action: 'issuer_register', issuerAddress: '<this wallet>', confirm: true }) from the contract owner wallet, then retry.",
      false
    ) as any;
  }
  const schemaOk = Boolean(
    await readContract(ATTESTATION_ADDRESS, ATTESTATION_ABI, "schemas", [SCHEMA_HASH], { skipCache: true })
  );
  if (!schemaOk) {
    return formatStructuredError(
      "The COVENANT_TASK_COMPLETION schema is not registered on this deployment.",
      "CovenantAttestation.attest reverts SchemaNotRegistered for an unknown schema hash.",
      "Register it with corven_attest({ action: 'schema_register', confirm: true }) from the contract owner wallet.",
      false
    ) as any;
  }
  return null;
}

export function registerAttestTools(server: McpServer): void {
  server.registerTool(
    "corven_attest",
    {
      title: "Attestation Manager",
      description:
        "ERC-8004 attestation receipts to prove task completion on-chain.\n\n" +
        "ACTIONS:\n" +
        "  create — Issue an attestation receipt (requires counterparty, dataHash)\n" +
        "  verify — Verify a specific receipt by ID (requires receiptId)\n" +
        "  batch — Issue multiple attestations at once (requires subjects, dataHashes)\n" +
        "  get — List all attestation IDs for an address (requires address)\n" +
        "  issuer_register — Let a wallet issue attestations (owner only; requires the owner wallet)\n" +
        "  schema_register — Register the attestation schema (owner only)\n\n" +
        "PRECONDITIONS: create and batch check that this wallet is a registered issuer and that the schema exists, and say which one is missing instead of letting the transaction revert.\n\n" +
        "TYPES: 0=TaskCompleted, 1=AgentVerified, 2=CapabilityProven, 3=ReputationVerified, 4=DisputeResolved, 5=InsuranceClaimed\n\n" +
        "WHEN TO USE: When you need cryptographic proof of task completion or agent verification.\n\n" +
        "NEXT STEP: Share receipt with corven_reputation({ action: 'export' }) for cross-platform trust.\n\n" +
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

        if (action === "create") {
          const counterparty = args.counterparty as string;
          const dataHash = args.dataHash as string;
          if (!counterparty || !dataHash) {
            return formatStructuredError("Missing required fields.", "create requires counterparty and dataHash.", "Provide counterparty (address) and dataHash (hash string).", true);
          }
          const blocked = await attestPrecondition();
          if (blocked) return blocked;
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Issue attestation receipt on-chain",
              counterparty,
              schemaHash: SCHEMA_HASH,
              dataHash,
              toProceed: "Call corven_attest again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const expiresAt = args.expiresAt || Math.floor(Date.now() / 1000) + 86400 * 365;
          const dataHashBytes = dataHash.startsWith("0x") ? dataHash as `0x${string}` : keccak256(toBytes(dataHash));
          const result = await executeOrPrepare(
            ATTESTATION_ADDRESS,
            ATTESTATION_ABI,
            "attest",
            [counterparty as Address, SCHEMA_HASH, dataHashBytes, expiresAt],
            undefined,
            "CovenantAttestation"
          );
          return formatTxResult(result);
        }

        if (action === "issuer_register") {
          // CovenantAttestation.attest reverts NotAuthorizedIssuer unless the
          // caller was registered, and nothing in this server could register
          // one, so create could never succeed. registerIssuer is owner-only.
          const account = getAccount();
          if (!account) {
            return formatStructuredError("No private key configured.", "Registering an issuer needs a wallet.", "Set up a wallet to perform write operations.", false);
          }
          const issuer = (args.issuerAddress || account.address) as Address;
          const owner = (await readContract(ATTESTATION_ADDRESS, ATTESTATION_ABI, "owner", [], { skipCache: true })) as Address;
          if (owner.toLowerCase() !== account.address.toLowerCase()) {
            return formatStructuredError(
              "Only the attestation contract owner can register an issuer.",
              `CovenantAttestation.registerIssuer is onlyOwner; the owner is ${owner}, this wallet is ${account.address}.`,
              "Run this from the owner wallet.",
              false
            );
          }
          const already = Boolean(await readContract(ATTESTATION_ADDRESS, ATTESTATION_ABI, "isIssuer", [issuer], { skipCache: true }));
          if (already) {
            return formatReadResult({ issuer, alreadyIssuer: true }, "Issuer Already Registered");
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Register attestation issuer",
              issuer,
              cost: "Gas only",
              toProceed: "Call corven_attest again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const result = await executeOrPrepare(
            ATTESTATION_ADDRESS, ATTESTATION_ABI, "registerIssuer",
            [issuer, args.issuerName || ""],
            undefined,
            "CovenantAttestation"
          );
          return formatTxResult(result);
        }

        if (action === "schema_register") {
          const account = getAccount();
          if (!account) {
            return formatStructuredError("No private key required.", "Registering a schema needs a wallet.", "Set up a wallet to perform write operations.", false);
          }
          const schema = args.schemaHash
            ? (args.schemaHash.startsWith("0x") ? args.schemaHash as `0x${string}` : keccak256(toBytes(args.schemaHash)))
            : SCHEMA_HASH;
          const owner = (await readContract(ATTESTATION_ADDRESS, ATTESTATION_ABI, "owner", [], { skipCache: true })) as Address;
          if (owner.toLowerCase() !== account.address.toLowerCase()) {
            return formatStructuredError(
              "Only the attestation contract owner can register a schema.",
              `CovenantAttestation.registerSchema is onlyOwner; the owner is ${owner}, this wallet is ${account.address}.`,
              "Run this from the owner wallet.",
              false
            );
          }
          const already = Boolean(await readContract(ATTESTATION_ADDRESS, ATTESTATION_ABI, "schemas", [schema], { skipCache: true }));
          if (already) {
            return formatReadResult({ schemaHash: schema, alreadyRegistered: true }, "Schema Already Registered");
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: "Register attestation schema",
              schemaHash: schema,
              cost: "Gas only",
              toProceed: "Call corven_attest again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const result = await executeOrPrepare(
            ATTESTATION_ADDRESS, ATTESTATION_ABI, "registerSchema",
            [schema, args.schemaName || "COVENANT_TASK_COMPLETION"],
            undefined,
            "CovenantAttestation"
          );
          return formatTxResult(result);
        }

        if (action === "verify") {
          const receiptId = args.receiptId as string;
          if (!receiptId) {
            return formatStructuredError("Missing required field.", "verify requires receiptId.", "Provide the attestation ID (bytes32 hex or string).", true);
          }
          const id = parseReceiptId(receiptId);
          const [valid, attestation] = await readContract(
            ATTESTATION_ADDRESS, ATTESTATION_ABI, "verify", [id]
          ) as [boolean, any];
          return formatReadResult({
            attestationId: id,
            valid,
            issuer: attestation.issuer,
            subject: attestation.subject,
            schemaHash: attestation.schemaHash,
            dataHash: attestation.dataHash,
            issuedAt: Number(attestation.issuedAt),
            expiresAt: Number(attestation.expiresAt),
            revoked: attestation.revoked,
          }, valid ? "Attestation Valid" : "Attestation Invalid");
        }

        if (action === "batch") {
          const blocked = await attestPrecondition();
          if (blocked) return blocked;
          const subjects = (args.subjects || []) as string[];
          const dataHashes = (args.dataHashes || []) as string[];
          if (subjects.length === 0 || dataHashes.length === 0 || subjects.length !== dataHashes.length) {
            return formatStructuredError("Invalid batch input.", "subjects and dataHashes must be non-empty arrays of equal length.", "Provide matching arrays of addresses and data hashes.", true);
          }
          if (!args.confirm) {
            return formatReadResult({
              confirmationRequired: true,
              action: `Issue ${subjects.length} attestation(s) on-chain`,
              subjects,
              toProceed: "Call corven_attest again with confirm: true",
            }, "CONFIRMATION REQUIRED");
          }
          const expiresAt = args.expiresAt || Math.floor(Date.now() / 1000) + 86400 * 365;
          const hashBytes = dataHashes.map(h => (h.startsWith("0x") ? h : keccak256(toBytes(h))) as `0x${string}`);
          const result = await executeOrPrepare(
            ATTESTATION_ADDRESS,
            ATTESTATION_ABI,
            "attestBatch",
            [subjects as Address[], SCHEMA_HASH, hashBytes, expiresAt],
            undefined,
            "CovenantAttestation"
          );
          return formatTxResult(result);
        }

        if (action === "get") {
          const addr = (args.address || getAccount()?.address) as string;
          if (!addr) {
            return formatStructuredError("Missing required field.", "get requires address.", "Provide an agent address.", true);
          }
          const ids = await readContract(
            ATTESTATION_ADDRESS, ATTESTATION_ABI, "getAgentAttestations", [addr as Address]
          ) as `0x${string}`[];
          const count = await readContract(
            ATTESTATION_ADDRESS, ATTESTATION_ABI, "attestationCount", []
          ) as bigint;
          return formatReadResult({
            address: addr,
            totalAttestations: Number(count),
            attestationIds: ids,
          }, `Attestations for ${addr}`);
        }

        return formatStructuredError("Unknown action.", "Valid actions: create, verify, batch, get.", "Pass a valid action string.", true);
      } catch (e) {
        const parsed = parseContractError(e);
        return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
      }
    }
  );
}
