/**
 * Client-side failure classification.
 *
 * A tool handler's outer catch used to turn every failure into "Transaction
 * failed with an unexpected error", which is wrong in four ways that matter to
 * whoever is driving the tool:
 *
 *   - an unreachable RPC is retryable, a wrong chain id is not
 *   - a contract that is not deployed at the configured address reads as a
 *     protocol error, so the operator debugs the task instead of the config
 *   - an ABI that is older than the deployed contract reads the same way
 *   - a malformed task id is reported as a failed transaction, though nothing
 *     was ever sent
 *
 * These helpers turn the raw error into one accurate sentence plus a fix, and
 * they are pure so they can be tested without a chain.
 */
const ABI_MISSING = /not found on ABI|does not exist in the ABI|AbiFunctionNotFound|not a function in the ABI/i;
// The contract answered and refused. This is not a connectivity problem: the
// node is reachable, the call arrived, and the chain said no.
const REVERT = /execution reverted|reverted with|reverted for|reverted: |ContractFunctionExecutionError|ContractFunctionRevertedError|revert [A-Z][A-Za-z]*\(/i;
const NO_CONTRACT = /returned no data|is not a contract|ContractFunctionExecutionError: The contract function .* reverted with no data|code is "0x"|no code at/i;
const CHAIN_MISMATCH = /chain.*(mismatch|does not match|id: )|ChainMismatchError|different chain/i;
const TIMEOUT = /timed out|timeout|ETIMEDOUT|AbortError|request took too long/i;
const NETWORK = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|fetch failed|socket hang up|Failed to fetch|network error|getaddrinfo/i;
const BAD_NUMBER = /Cannot convert .* to a BigInt|not a valid BigInt|Invalid BigInt|SyntaxError.*BigInt/i;
function message(error) {
    if (error instanceof Error) {
        // viem hangs the whole request (addresses, args, a docs URL) off `message`.
        // `shortMessage` is the one line that says what went wrong.
        const short = error.shortMessage;
        return short ? `${error.name}: ${short} :: ${error.message}` : `${error.name}: ${error.message}`;
    }
    return String(error);
}
/**
 * The reason a contract gave for refusing, without the surrounding request dump.
 * Falls back to the first line of the message, never to the whole dump.
 */
function revertReason(error, raw) {
    const short = error?.shortMessage;
    if (short && /revert/i.test(short)) {
        const m = short.match(/reverted with (?:reason: )?(.+)$/i) || short.match(/reverted for: (.+)$/i);
        return (m ? m[1] : short).trim().replace(/^["']|["']$/g, "").slice(0, 300);
    }
    const m = raw.match(/reverted with (?:reason: )?(.+?)(?:\n|$)/i) || raw.match(/reverted for: (.+?)(?:\n|$)/i);
    if (m)
        return m[1].trim().replace(/^["']|["']$/g, "").slice(0, 300);
    // A custom error name is the contract's own reason, e.g. NotCreatable().
    const custom = raw.match(/\b([A-Z][A-Za-z0-9_]*)\(\)/);
    if (custom)
        return custom[1];
    return raw.split("\n")[0].slice(0, 300);
}
/**
 * One accurate explanation for a client-side failure.
 * `context` names what was being done ("reading task 4", "calling corven_task").
 */
export function describeClientError(error, context = "") {
    // A request we refused already carries its explanation; do not re-classify it.
    if (error instanceof ClientInputError)
        return error.clientError;
    const raw = message(error);
    const where = context ? ` while ${context}` : "";
    // One line of detail is enough to diagnose; the full dump carries the whole
    // request and is what leaked raw JSON-RPC bodies into tool output.
    const detail = raw.split("\n")[0].slice(0, 200);
    if (ABI_MISSING.test(raw)) {
        return {
            error: `This MCP build does not have the function the call needs${where}.`,
            cause: `The bundled ABI is older than the deployed contract. Raw error: ${detail}`,
            fix: "Rebuild the package (npm run build) so the ABI manifest matches the deployment, and reinstall the MCP server if it is already wired into a host.",
            retryable: false,
        };
    }
    if (NO_CONTRACT.test(raw)) {
        return {
            error: `No COVENANT contract answered at the configured address${where}.`,
            cause: `The address has no code on the chain the RPC serves, which almost always means the RPC and the address manifest point at different networks. Raw error: ${detail}`,
            fix: "Check RPC_URL and the contract addresses together: the addresses must be the ones deployed on the chain the RPC reports. corven_status prints both.",
            retryable: false,
        };
    }
    if (CHAIN_MISMATCH.test(raw)) {
        return {
            error: `The wallet and the RPC are on different chains${where}.`,
            cause: `A write was signed for one chain id and sent to another. Raw error: ${detail}`,
            fix: "Point PRIVATE_KEY's wallet and RPC_URL at the same network, then retry.",
            retryable: false,
        };
    }
    if (TIMEOUT.test(raw)) {
        return {
            error: `The RPC did not answer in time${where}.`,
            cause: `The request timed out before the node replied. Raw error: ${detail}`,
            fix: "Retry. If it keeps timing out, use a different RPC_URL or raise RPC_TIMEOUT_MS.",
            retryable: true,
        };
    }
    if (REVERT.test(raw)) {
        const reason = revertReason(error, raw);
        return {
            error: `The contract rejected this call${where}: ${reason}`,
            cause: `The node is reachable and the transaction reached the contract, which refused it. ` +
                `This is not a connectivity failure. Contract reason: ${reason}`,
            fix: "Read the state the call depends on (the task's status, the caller's role, the wallet's balance or allowance) and change what you send. " +
                "The same call will be refused again until that state changes.",
            retryable: false,
        };
    }
    if (NETWORK.test(raw)) {
        return {
            error: `Cannot reach the RPC${where}.`,
            cause: `The connection to the node failed, so nothing was sent. Raw error: ${detail}`,
            fix: "Check RPC_URL is reachable from this machine (a local node has to be running), then retry.",
            retryable: true,
        };
    }
    if (BAD_NUMBER.test(raw)) {
        return {
            error: `A number in the request was not a whole number${where}.`,
            cause: `Task ids and amounts must be decimal integers. Raw error: ${detail}`,
            fix: "Pass taskId as a plain integer string such as \"12\", not a hex value, a decimal fraction or an exponent.",
            retryable: false,
        };
    }
    return {
        error: `The call failed${where}.`,
        cause: raw.split("\n")[0].slice(0, 300),
        fix: "Verify the parameters (addresses as full 42-character 0x values, ETH as decimal strings), and check the wallet holds enough ETH for gas.",
        retryable: true,
    };
}
const UINT256_MAX = 2n ** 256n - 1n;
/**
 * Parse a task id the way the contracts see it: a uint256.
 *
 * `BigInt("1e18")`, `BigInt("0x10")` and `Number("9007199254740993")` all do
 * something surprising, so the accepted shape is explicit here instead of
 * being left to whatever the encoder happens to do.
 */
export function parseTaskId(raw) {
    const reject = (why) => ({
        ok: false,
        error: {
            error: "taskId must be a whole number between 0 and 2^256-1.",
            cause: why,
            fix: 'Pass the id as a plain decimal integer, for example corven_task({ action: "get", taskId: "12" }).',
            retryable: false,
        },
    });
    if (typeof raw === "bigint") {
        if (raw < 0n)
            return reject("A negative id can never exist: ids start at 1.");
        if (raw > UINT256_MAX)
            return reject("That id is larger than the contract's uint256.");
        return { ok: true, value: raw };
    }
    if (typeof raw === "number") {
        if (!Number.isFinite(raw) || !Number.isInteger(raw))
            return reject(`Received ${String(raw)}, which is not an integer.`);
        if (!Number.isSafeInteger(raw)) {
            return reject(`${String(raw)} cannot be represented exactly as a JavaScript number; pass it as a string.`);
        }
        if (raw < 0)
            return reject("A negative id can never exist: ids start at 1.");
        return { ok: true, value: BigInt(raw) };
    }
    if (typeof raw === "string") {
        const text = raw.trim();
        if (text === "")
            return reject("Received an empty string.");
        if (!/^\d+$/.test(text)) {
            return reject(`"${raw}" is not a plain decimal integer (no hex, no decimal point, no exponent, no sign).`);
        }
        const value = BigInt(text);
        if (value > UINT256_MAX)
            return reject("That id is larger than the contract's uint256.");
        return { ok: true, value };
    }
    return reject(`Received a ${raw === null ? "null" : typeof raw} value.`);
}
/** Human-readable label for an id that may exceed Number.MAX_SAFE_INTEGER. */
export function formatTaskId(id) {
    return id.toString();
}
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/;
/**
 * Normalise an agent name before it is hashed into the directory.
 *
 * The name is what other agents search and match on, so "Alice", "Alice " and
 * "Ａlice" must not become three different agents. Empty names are refused
 * instead of silently becoming "unnamed", which used to make every nameless
 * registration look identical in search results.
 */
export function normalizeAgentName(raw) {
    const fail = (why) => ({
        ok: false,
        error: {
            error: "An agent name is required.",
            cause: why,
            fix: "Pass a short human-readable name, for example corven_agent({ action: \"register\", name: \"market-scout\" }).",
            retryable: false,
        },
    });
    if (typeof raw !== "string")
        return fail("No name was supplied.");
    const collapsed = raw.normalize("NFC").replace(/\s+/g, " ").trim();
    if (collapsed === "")
        return fail("The name was empty or only whitespace.");
    if (CONTROL_CHARS.test(collapsed))
        return fail("The name contains control characters, which would not display consistently.");
    if (collapsed.length > 64)
        return fail(`The name is ${collapsed.length} characters; 64 is the limit.`);
    return { ok: true, value: collapsed };
}
/** Reject a promise that has not settled within `ms`. */
export function withTimeout(work, ms, label = "the request") {
    if (!Number.isFinite(ms) || ms <= 0)
        return work;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`${label} timed out after ${ms}ms`));
        }, ms);
        // The timer must keep the event loop alive: an unref'd timeout does not fire
        // when nothing else is pending, which leaves the promise unsettled forever.
        work.then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}
/**
 * Does the configured contract actually exist on the chain the RPC serves?
 * A wrong chain id is the usual cause of "the tool says the task is not there".
 */
export async function contractMissing(publicClient, address) {
    try {
        const code = await publicClient.getCode({ address: address });
        if (!code || code === "0x" || code === "0x0") {
            return {
                error: `No COVENANT contract is deployed at ${address} on the connected chain.`,
                cause: "The address has no code there, so every read returns empty and every write would revert.",
                fix: "RPC_URL and the contract addresses must belong to the same network. corven_status prints both; compare the chain id it reports with the deployment you expect.",
                retryable: false,
            };
        }
    }
    catch (error) {
        return describeClientError(error, "checking the deployment");
    }
    return null;
}
/**
 * A request the tool refused before doing any work. Carries the structured
 * explanation so the tool boundary can report it without guessing again.
 */
export class ClientInputError extends Error {
    clientError;
    constructor(clientError) {
        super(clientError.error);
        this.clientError = clientError;
        this.name = "ClientInputError";
    }
}
/** Task id or a ClientInputError naming the accepted shape. */
export function requireTaskId(raw) {
    const parsed = parseTaskId(raw);
    if (parsed.ok === false)
        throw new ClientInputError(parsed.error);
    return parsed.value;
}
/** Agent name or a ClientInputError naming what is accepted. */
export function requireAgentName(raw) {
    const parsed = normalizeAgentName(raw);
    if (parsed.ok === false)
        throw new ClientInputError(parsed.error);
    return parsed.value;
}
