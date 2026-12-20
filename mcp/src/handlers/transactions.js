/**
 * Transaction utilities: result formatting for MCP tool responses.
 *
 * The renderer here is the only thing standing between the contracts and the
 * person reading a tool result, so it renders what it was given. It used to
 * print an array of objects as "[N items]" and a nested object as
 * "[nested object]", which turned every list action into a count: task ids,
 * agent rows, leaderboard entries and match rows were all discarded after
 * being fetched.
 */
import { formatEther } from "viem";
import { getExplorerTxUrl } from "../config.js";
import { sanitizeErrorMessage } from "../schemas.js";
/** Rows printed per array before the rest is summarised. */
const MAX_ROWS = 50;
// ============================================================
// Format tx result for MCP tool response (Human-readable text)
// ============================================================
export function formatTxResult(result) {
    if (result.status === "success") {
        const etherUrl = getExplorerTxUrl(result.txHash);
        const gasEth = formatEther(BigInt(result.gasUsed) * BigInt(10 ** 9)); // Rough estimate at 1 gwei
        return {
            content: [
                {
                    type: "text",
                    text: `Transaction successful.\n\nTx: ${result.txHash}\nBlock: ${result.blockNumber}\nGas used: ${result.gasUsed} (about ${gasEth} ETH at 1 gwei)\n\nView on explorer: ${etherUrl}`,
                },
            ],
        };
    }
    if (result.status === "prepared") {
        const valueEth = result.value !== undefined ? formatEther(BigInt(result.value)) : "0";
        const expiresAtStr = result.expiresAt ? new Date(result.expiresAt * 1000).toISOString() : "N/A";
        return {
            content: [
                {
                    type: "text",
                    text: `Transaction prepared for signing.\n\nTo: ${result.to}\nValue: ${valueEth} ETH${result.chainId ? `\nChain ID: ${result.chainId}` : ""}${result.nonce !== undefined ? `\nNonce: ${result.nonce}` : ""}\nExpires: ${expiresAtStr}\n\nSign and broadcast this transaction from your wallet.`,
                },
            ],
        };
    }
    // Error. The message is the whole story: appending "check your wallet
    // balance" to a rate-limit refusal or a contract revert pointed the reader at
    // a cause that was never the problem.
    return {
        content: [
            {
                type: "text",
                text: `Transaction not sent: ${result.error}${result.reason && result.reason !== result.error ? `\n\nDetail: ${result.reason}` : ""}`,
            },
        ],
        isError: true,
    };
}
// ============================================================
// Format read result for MCP tool response (Human-readable text)
// ============================================================
export function formatReadResult(data, label) {
    // A read that reports an error is an error, even though nothing was sent.
    // These used to come back with isError unset, so the caller read the failure
    // as data.
    if (isErrorPayload(data)) {
        const detail = typeof data.error === "string" ? data.error : JSON.stringify(data.error);
        const extra = Object.entries(data)
            .filter(([k]) => k !== "error")
            .map(([k, v]) => `${formatFieldName(k)}: ${formatScalar(k, v)}`);
        return {
            content: [
                {
                    type: "text",
                    text: `${label ? label + "\n\n" : ""}${detail}${extra.length ? `\n\n${extra.join("\n")}` : ""}`,
                },
            ],
            isError: true,
        };
    }
    const lines = [];
    if (label) {
        lines.push(label);
        lines.push("");
    }
    renderAny(data, lines, 0);
    return { content: [{ type: "text", text: lines.join("\n") }] };
}
function isErrorPayload(data) {
    return (data !== null &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        Object.prototype.hasOwnProperty.call(data, "error") &&
        data.error !== null &&
        data.error !== undefined &&
        data.success === undefined);
}
// ─── Rendering ───────────────────────────────────────────────
function renderAny(data, lines, depth) {
    if (data === null || data === undefined) {
        lines.push("(no data)");
        return;
    }
    if (Array.isArray(data)) {
        renderArray(data, lines, depth);
        return;
    }
    if (typeof data === "object") {
        renderObject(data, lines, depth);
        return;
    }
    lines.push(formatScalar(undefined, data));
}
function renderObject(obj, lines, depth) {
    const pad = "  ".repeat(depth);
    for (const [key, value] of Object.entries(obj)) {
        const label = fieldLabel(key);
        if (value === null || value === undefined) {
            lines.push(`${pad}${label}: —`);
        }
        else if (Array.isArray(value)) {
            if (value.length === 0) {
                lines.push(`${pad}${label}: (none)`);
            }
            else if (value.every((v) => v === null || typeof v !== "object")) {
                lines.push(`${pad}${label}: ${value.map((v) => formatScalar(key, v)).join(", ")}`);
            }
            else {
                lines.push(`${pad}${label} (${value.length}):`);
                renderArray(value, lines, depth + 1);
            }
        }
        else if (typeof value === "object") {
            lines.push(`${pad}${label}:`);
            renderObject(value, lines, depth + 1);
        }
        else {
            lines.push(`${pad}${label}: ${formatScalar(key, value)}`);
        }
    }
}
function renderArray(arr, lines, depth) {
    const pad = "  ".repeat(depth);
    const rows = arr.slice(0, MAX_ROWS);
    rows.forEach((item, i) => {
        if (item !== null && typeof item === "object" && !Array.isArray(item)) {
            const parts = Object.entries(item)
                .map(([k, v]) => `${fieldLabel(k)}: ${formatNested(k, v)}`)
                .join(" | ");
            lines.push(`${pad}[${i}] ${parts}`);
        }
        else if (Array.isArray(item)) {
            lines.push(`${pad}[${i}] ${item.map((v) => formatScalar(undefined, v)).join(", ")}`);
        }
        else {
            lines.push(`${pad}[${i}] ${formatScalar(undefined, item)}`);
        }
    });
    if (arr.length > rows.length) {
        lines.push(`${pad}… ${arr.length - rows.length} more not shown (${arr.length} total)`);
    }
}
/** One-line rendering of a value inside a list row. */
function formatNested(key, value) {
    if (value === null || value === undefined)
        return "—";
    if (Array.isArray(value)) {
        if (value.length === 0)
            return "(none)";
        if (value.every((v) => v === null || typeof v !== "object")) {
            return value.map((v) => formatScalar(key, v)).join(", ");
        }
        return value
            .map((v) => v !== null && typeof v === "object"
            ? "{" + Object.entries(v).map(([k, x]) => `${fieldLabel(k)}: ${formatNested(k, x)}`).join(", ") + "}"
            : formatScalar(key, v))
            .join(", ");
    }
    if (typeof value === "object") {
        return "{" + Object.entries(value).map(([k, x]) => `${fieldLabel(k)}: ${formatNested(k, x)}`).join(", ") + "}";
    }
    return formatScalar(key, value);
}
// ─── Field labels and value formatting ───────────────────────
const FIELD_LABELS = {
    // Agent
    did: "DID",
    wallet: "Wallet",
    reputation: "Reputation",
    isActive: "Active",
    active: "Active",
    tasksCompleted: "Tasks Done",
    tasksFailed: "Tasks Failed",
    stakedAmount: "Stake",
    stake: "Stake",
    registeredAt: "Registered",
    lastTaskAt: "Last Task",
    lastActivity: "Last Activity",
    name: "Name",
    totalValueTransacted: "Total Volume",
    totalValueTransferred: "Total Volume",
    capabilities: "Capabilities",
    // Task
    client: "Client",
    worker: "Worker",
    payment: "Payment",
    paymentEth: "Payment",
    deadline: "Deadline",
    descriptionHash: "Description",
    deliverableHash: "Deliverable",
    status: "Status",
    statusLabel: "Status",
    priority: "Priority",
    createdAt: "Created",
    completedAt: "Completed",
    usesMilestones: "Milestones",
    taskId: "Task ID",
    taskIds: "Task IDs",
    // Open task
    maxPayment: "Max Payment",
    selectedWorker: "Selected Worker",
    selectedPriceEth: "Selected Price",
    maxPaymentEth: "Max Payment",
    // Bid
    priceEth: "Bid Price",
    timeEstimate: "Time Estimate",
    proposalHash: "Proposal",
    bidAt: "Bid Time",
    bidder: "Bidder",
    // Stats
    totalAgents: "Total Agents",
    totalTasks: "Total Tasks",
    completedTasks: "Completed Tasks",
    totalVolume: "Total Volume",
    totalFees: "Protocol Fees",
    activeAgents: "Active Agents",
    totalFeesEth: "Protocol Fees",
    count: "Count",
    // Misc
    collectiveId: "Collective ID",
    batchId: "Batch ID",
    receiptCount: "Receipts",
    poolBalanceEth: "Pool Balance",
    coveragePercent: "Coverage",
    interactionType: "Type",
    typeLabel: "Type",
    issuer: "Issuer",
    counterparty: "Counterparty",
    dataHash: "Data Hash",
    valid: "Valid",
    // Batch
    workers: "Workers",
    totalPayment: "Total Payment",
    aggregationSpec: "Aggregation",
    // Collective
    minContribution: "Min Contribution",
    treasury: "Treasury",
    maxMembers: "Max Members",
    memberCount: "Members",
    members: "Members",
    // Dispute
    disputeId: "Dispute ID",
    inFavorOfWorker: "For Worker",
    votesForWorker: "Votes For Worker",
    votesForClient: "Votes For Client",
    votesFor: "Votes For",
    votesAgainst: "Votes Against",
    resolved: "Resolved",
    // Training / grants / govern
    title: "Title",
    price: "Price",
    instructor: "Instructor",
    enrollmentCount: "Enrollments",
    amount: "Amount",
    applicant: "Applicant",
    proposalType: "Type",
    proposer: "Proposer",
    // Attestation
    attestationId: "Attestation ID",
    attestationIds: "Attestation IDs",
    subject: "Subject",
    issuedAt: "Issued",
    expiresAt: "Expires",
    revoked: "Revoked",
    totalAttestations: "Total Attestations",
};
function fieldLabel(key) {
    return FIELD_LABELS[key] || formatFieldName(key);
}
const WEI_KEYS = /payment|stake|balance|treasury|contribution|amount|price|budget|value|fee/i;
const TIME_KEYS = /^(deadline|createdAt|completedAt|registeredAt|lastTaskAt|bidAt|issuedAt|expiresAt|lastActivity|timestamp|votingEnd|startTime|endTime|requestedAt|completedAt)$/;
function formatScalar(key, value) {
    if (value === null || value === undefined)
        return "—";
    if (typeof value === "bigint") {
        if (key && WEI_KEYS.test(key)) {
            try {
                return `${formatEther(value)} ETH`;
            }
            catch {
                return value.toString();
            }
        }
        if (key && TIME_KEYS.test(key) && value > 0n) {
            const iso = timestampToIso(value);
            if (iso)
                return iso;
        }
        return value.toString();
    }
    if (typeof value === "string") {
        // Decimal strings that are really wei, as returned by JSON-serialised reads.
        if (key && WEI_KEYS.test(key) && /^\d{7,}$/.test(value)) {
            try {
                return `${formatEther(BigInt(value))} ETH`;
            }
            catch {
                /* fall through */
            }
        }
        if (key && TIME_KEYS.test(key) && /^\d{9,11}$/.test(value)) {
            const iso = timestampToIso(BigInt(value));
            if (iso)
                return iso;
        }
        if (/^0x[0-9a-fA-F]{40}$/.test(value))
            return `${value.slice(0, 6)}...${value.slice(-4)}`;
        return value;
    }
    if (typeof value === "number") {
        if (key === "status")
            return taskStatusLabel(value);
        return String(value);
    }
    if (typeof value === "boolean")
        return value ? "Yes" : "No";
    return String(value);
}
const TASK_STATUS_LABELS = ["None", "Created", "Funded", "Submitted", "Disputed", "Completed", "Failed", "Cancelled", "Settled"];
function taskStatusLabel(value) {
    return TASK_STATUS_LABELS[value] ?? String(value);
}
function timestampToIso(seconds) {
    const ms = Number(seconds) * 1000;
    const date = new Date(ms);
    const year = date.getUTCFullYear();
    if (!Number.isFinite(ms) || year < 2000 || year > 2100)
        return null;
    return `${date.toISOString().split(".")[0]} UTC`;
}
function formatFieldName(name) {
    return name
        .replace(/([A-Z])/g, " $1")
        .replace(/^./, (s) => s.toUpperCase())
        .trim();
}
// ============================================================
// Format error for MCP tool response
// ============================================================
export function formatError(error) {
    const msg = error instanceof Error ? error.message : String(error);
    const sanitized = sanitizeErrorMessage(msg);
    // Make error messages more concise
    let concise = sanitized;
    if (concise.includes("Transaction reverted")) {
        // Extract just the reason if present
        const reasonMatch = concise.match(/reason[:\s]+(.+?)(?:\n|$)/i);
        if (reasonMatch) {
            concise = reasonMatch[1].trim();
        }
        else {
            concise = "Transaction reverted";
        }
    }
    return {
        content: [{ type: "text", text: `Something went wrong: ${concise}` }],
        isError: true,
    };
}
