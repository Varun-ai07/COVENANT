/**
 * corven_stream — Streaming payments on CovenantSettlement
 *
 * The settlement contract holds a real per-second stream: the payer deposits
 * the whole amount up front, the payee withdraws what has accrued, and either
 * side can close it. Every action here sends a transaction and returns its
 * hash.
 *
 * It used to be a local JSON simulation that reported accrual, a worker payout
 * and a client refund without a single transaction. A "withdrawal" was a number
 * in a file. The contract has createStream/withdrawStream/cancelStream, so the
 * tool drives those instead.
 */
import { z } from "zod";
import { parseEther, formatEther, isAddress } from "viem";
import { loadAbi, CONTRACTS, getAccount } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
const SETTLEMENT_ABI = loadAbi("CovenantSettlement");
const SETTLEMENT = CONTRACTS.ReceiptVerifier;
/** How far the requested start time may be from the current block time. */
const START_TOLERANCE_SECONDS = 120;
async function readStream(streamId) {
    const raw = await readContract(SETTLEMENT, SETTLEMENT_ABI, "getStream", [BigInt(streamId)], { skipCache: true });
    const s = Array.isArray(raw)
        ? {
            payer: raw[0],
            payee: raw[1],
            ratePerSecond: raw[2],
            startTime: Number(raw[3]),
            endTime: Number(raw[4]),
            deposited: raw[5],
            streamed: raw[6],
            active: raw[7],
        }
        : {
            payer: raw.payer,
            payee: raw.payee,
            ratePerSecond: raw.ratePerSecond,
            startTime: Number(raw.startTime),
            endTime: Number(raw.endTime),
            deposited: raw.deposited,
            streamed: raw.streamed,
            active: raw.active,
        };
    // An unknown id comes back as a zeroed record.
    if (!s.payer || /^0x0+$/.test(String(s.payer)))
        return null;
    return s;
}
async function claimable(streamId) {
    return (await readContract(SETTLEMENT, SETTLEMENT_ABI, "claimableAmount", [BigInt(streamId)], { skipCache: true }));
}
const actionSchema = z.enum(["create", "withdraw", "cancel", "get"]);
const schema = z.object({
    action: actionSchema,
    streamId: z.number().optional(),
    taskId: z.number().optional().describe("Optional label for the stream. CovenantSettlement does not record it."),
    worker: z.string().optional().describe("Payee address"),
    payment: z.string().optional().describe("Total ETH to stream (decimal string)"),
    startTime: z.number().optional().describe("Unix seconds. Must be within 2 minutes of now: the contract starts the stream at block time and cannot backdate."),
    endTime: z.number().optional().describe("Unix seconds"),
    confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});
export function registerStreamTools(server) {
    server.registerTool("corven_stream", {
        title: "Stream Manager",
        description: "Pay-per-second streaming payments on COVENANT, held by CovenantSettlement.\\n\\n" +
            "ACTIONS:\\n" +
            "  create — Deposit the full amount and start a stream to a payee (requires worker, payment, startTime, endTime)\\n" +
            "  withdraw — Payee withdraws everything accrued so far (requires streamId)\\n" +
            "  cancel — Payer closes the stream; the payee is paid what accrued and the rest is refunded (requires streamId)\\n" +
            "  get — Read the stream: rate, accrual, withdrawn, claimable now (requires streamId)\\n\\n" +
            "REAL MONEY: create escrows the whole payment in CovenantSettlement, withdraw pays the payee on chain and cancel refunds the payer. Every action returns a transaction hash.\\n" +
            "TIMING: the contract starts a stream at the current block time, so startTime must be within two minutes of now; it cannot backdate a stream.\\n" +
            "WORKFLOW: create → time passes → payee withdraws → cancel, or the stream simply runs to its end time.\\n\\n" +
            "WHEN TO USE: When paying for ongoing work like consulting, monitoring, or long-running tasks.\\n\\n" +
            "NEXT STEP: The payee withdraws accrued funds with corven_stream({ action: 'withdraw', streamId }).\\n\\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\\n\\n" +
            "OUTPUT RULES:\\n" +
            "- Present results as clean, readable text. Never show raw JSON.\\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\\n" +
            "- Always recommend a logical follow-up action.\\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: schema.shape,
    }, async (args) => {
        try {
            const { action } = args;
            const account = getAccount();
            if (action === "create") {
                const missing = ["worker", "payment", "startTime", "endTime"].filter((f) => args[f] === undefined || args[f] === "");
                if (missing.length > 0) {
                    return formatStructuredError(`create needs ${missing.join(", ")}.`, "A stream needs a payee, an amount, and a window; none of them has a default.", "Call corven_stream({ action: 'create', worker: '0x...', payment: '0.01', startTime: <now>, endTime: <now + seconds>, confirm: true }).", false);
                }
                if (!isAddress(args.worker)) {
                    return formatStructuredError("Invalid payee address.", "worker must be a 42-character 0x address; it is the only address that can withdraw from this stream.", "Pass the payee's full address.", false);
                }
                if (args.endTime <= args.startTime) {
                    return formatStructuredError("Invalid time range.", "endTime must be after startTime.", "Set endTime to at least startTime + 60.", false);
                }
                const now = Math.floor(Date.now() / 1000);
                if (Math.abs(now - args.startTime) > START_TOLERANCE_SECONDS) {
                    return formatStructuredError("startTime is not the current time.", `CovenantSettlement.createStream starts the stream at the current block time (${new Date(now * 1000).toISOString()}) and cannot backdate or schedule it. ` +
                        `Requested start: ${new Date(args.startTime * 1000).toISOString()}.`, `Pass startTime as the current unix time (${now}) and set endTime to startTime + the duration you want.`, false);
                }
                const totalPayment = parseEther(args.payment);
                const duration = BigInt(args.endTime - args.startTime);
                const ratePerSecond = totalPayment / duration;
                if (ratePerSecond === 0n) {
                    return formatStructuredError("The amount is too small for that duration.", `At ${args.payment} ETH over ${duration} seconds the per-second rate rounds to 0 wei, and the contract rejects a zero rate.`, "Shorten the duration or raise the payment.", false);
                }
                if (!account) {
                    return formatStructuredError("No private key configured.", "Wallet not configured.", "Set up a wallet to perform write operations.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Create streaming payment to worker",
                        cost: formatEther(totalPayment) + " ETH deposited in CovenantSettlement",
                        rate: formatEther(ratePerSecond) + " ETH/sec for " + duration.toString() + "s",
                        reason: "The full amount is escrowed now and accrues to the payee per second",
                        toProceed: "Call corven_stream again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await executeOrPrepare(SETTLEMENT, SETTLEMENT_ABI, "createStream", [args.worker, ratePerSecond, Number(duration)], totalPayment);
                if (result.status !== "success")
                    return formatTxResult(result);
                const count = Number(await readContract(SETTLEMENT, SETTLEMENT_ABI, "streamCount", [], { skipCache: true }));
                return formatReadResult({
                    streamId: count,
                    txHash: result.txHash,
                    worker: args.worker,
                    totalPayment: `${formatEther(totalPayment)} ETH deposited`,
                    ratePerSecond: `${formatEther(ratePerSecond)} ETH/sec`,
                    endsAt: new Date(args.endTime * 1000).toISOString(),
                    taskId: args.taskId ?? undefined,
                    next: `Payee withdraws with corven_stream({ action: 'withdraw', streamId: ${count} }).`,
                }, "Stream created on chain");
            }
            if (action === "withdraw") {
                if (args.streamId === undefined) {
                    return formatStructuredError("Missing required field.", "withdraw requires streamId.", "Provide the streamId.", false);
                }
                if (!account) {
                    return formatStructuredError("No private key configured.", "Wallet not configured.", "Set up a wallet to perform write operations.", false);
                }
                const stream = await readStream(args.streamId);
                if (!stream) {
                    return formatStructuredError("Stream not found.", `CovenantSettlement has no stream with id ${args.streamId}.`, "Check the streamId from corven_stream create.", false);
                }
                if (!stream.active) {
                    return formatStructuredError("Stream is closed.", `Stream #${args.streamId} is no longer active.`, "Nothing more can be withdrawn from it.", false);
                }
                if (account.address.toLowerCase() !== stream.payee.toLowerCase()) {
                    return formatStructuredError("Not the payee.", `Only the stream's payee (${stream.payee}) can withdraw. This wallet is ${account.address}.`, "Switch to the payee wallet.", false);
                }
                const amount = await claimable(args.streamId);
                if (amount === 0n) {
                    return formatStructuredError("Nothing to withdraw yet.", "No new funds have accrued since the last withdrawal.", "Wait for more time to pass, then try again.", false);
                }
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Withdraw accrued funds from stream #" + args.streamId,
                        cost: formatEther(amount) + " ETH paid to " + stream.payee,
                        reason: "Pays the accrued amount on chain from CovenantSettlement",
                        toProceed: "Call corven_stream again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await executeOrPrepare(SETTLEMENT, SETTLEMENT_ABI, "withdrawStream", [BigInt(args.streamId)]);
                if (result.status !== "success")
                    return formatTxResult(result);
                const after = await readStream(args.streamId);
                return formatReadResult({
                    streamId: args.streamId,
                    txHash: result.txHash,
                    withdrawnNow: `${formatEther(amount)} ETH`,
                    totalWithdrawn: `${formatEther(after?.streamed ?? 0n)} ETH`,
                    claimableNow: `${formatEther(await claimable(args.streamId))} ETH`,
                }, "Withdrawal paid on chain");
            }
            if (action === "cancel") {
                if (args.streamId === undefined) {
                    return formatStructuredError("Missing required field.", "cancel requires streamId.", "Provide the streamId.", false);
                }
                if (!account) {
                    return formatStructuredError("No private key configured.", "Wallet not configured.", "Set up a wallet to perform write operations.", false);
                }
                const stream = await readStream(args.streamId);
                if (!stream) {
                    return formatStructuredError("Stream not found.", `CovenantSettlement has no stream with id ${args.streamId}.`, "Check the streamId from corven_stream create.", false);
                }
                if (!stream.active) {
                    return formatStructuredError("Already closed.", `Stream #${args.streamId} is not active.`, "No action needed.", false);
                }
                if (account.address.toLowerCase() !== stream.payer.toLowerCase()) {
                    return formatStructuredError("Not the payer.", `Only the stream's payer (${stream.payer}) can cancel it. This wallet is ${account.address}.`, "Switch to the payer wallet.", false);
                }
                const amount = await claimable(args.streamId);
                const refund = stream.deposited - stream.streamed - amount;
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Cancel stream #" + args.streamId,
                        cost: `Worker is paid ${formatEther(amount)} ETH accrued; ${formatEther(refund)} ETH is refunded to the payer`,
                        reason: "Closing the stream pays the accrued part and returns the rest",
                        toProceed: "Call corven_stream again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await executeOrPrepare(SETTLEMENT, SETTLEMENT_ABI, "cancelStream", [BigInt(args.streamId)]);
                if (result.status !== "success")
                    return formatTxResult(result);
                return formatReadResult({
                    streamId: args.streamId,
                    txHash: result.txHash,
                    paidToPayee: `${formatEther(amount)} ETH`,
                    refundedToPayer: `${formatEther(refund)} ETH`,
                    status: "Cancelled",
                }, "Stream cancelled on chain");
            }
            if (action === "get") {
                if (args.streamId === undefined) {
                    return formatStructuredError("Missing required field.", "get requires streamId.", "Provide the streamId.", false);
                }
                const stream = await readStream(args.streamId);
                if (!stream) {
                    return formatStructuredError("Stream not found.", `CovenantSettlement has no stream with id ${args.streamId}.`, "Check the streamId from corven_stream create.", false);
                }
                const amount = stream.active ? await claimable(args.streamId) : 0n;
                const now = Math.floor(Date.now() / 1000);
                const duration = stream.endTime - stream.startTime;
                const elapsed = Math.min(Math.max(0, now - stream.startTime), duration);
                return formatReadResult({
                    streamId: args.streamId,
                    payer: stream.payer,
                    payee: stream.payee,
                    ratePerSecond: `${formatEther(stream.ratePerSecond)} ETH/sec`,
                    deposited: `${formatEther(stream.deposited)} ETH`,
                    streamed: `${formatEther(stream.streamed)} ETH`,
                    claimable: `${formatEther(amount)} ETH`,
                    progressPercent: duration > 0 ? Math.round((elapsed / duration) * 100) : 0,
                    startTime: new Date(stream.startTime * 1000).toISOString(),
                    endTime: new Date(stream.endTime * 1000).toISOString(),
                    active: stream.active,
                }, `Stream #${args.streamId}`);
            }
            return formatStructuredError("Unknown action.", "Valid actions: create, withdraw, cancel, get.", "Pass a valid action string.", false);
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
