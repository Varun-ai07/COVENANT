import { z } from "zod";
import { parseEther, formatEther } from "viem";
import { loadAbi, CONTRACTS } from "../config.js";
import { executeOrPrepare, readContract } from "../handlers/wallet.js";
import { formatTxResult, formatReadResult } from "../handlers/transactions.js";
import { formatStructuredError, parseContractError } from "../lib/formatResponse.js";
const ABI = loadAbi("TrainingMarketplace");
/**
 * TrainingMarketplace.trainings returns its struct as a positional tuple, not a
 * named object: reading .price off it yields undefined and formatting it threw
 * "Cannot read properties of undefined". Normalise both shapes.
 */
function asTraining(raw) {
    if (!raw)
        return null;
    if (Array.isArray(raw)) {
        return { instructor: raw[0], title: raw[1], price: raw[2], active: Boolean(raw[3]), enrollmentCount: raw[4] };
    }
    return {
        instructor: raw.instructor, title: raw.title, price: raw.price,
        active: Boolean(raw.active), enrollmentCount: raw.enrollmentCount,
    };
}
const actionSchema = z.enum(["create", "enroll", "complete", "list", "get"]);
const schema = z.object({
    action: actionSchema,
    title: z.string().optional(),
    description: z.string().optional(),
    price: z.string().optional(),
    capabilities: z.array(z.string()).optional(),
    duration: z.number().optional(),
    trainingId: z.number().optional(),
    confirm: z.boolean().optional().default(false).describe('NEVER set this yourself. ALWAYS ask the user first. Show the exact ETH cost and what will happen. Only set to true AFTER the user explicitly says yes.'),
});
export function registerTrainingTools(server) {
    server.registerTool("corven_training", {
        title: "Training Marketplace",
        description: "Create and sell agent training programs on COVENANT. 2.5% platform fee.\n\n" +
            "ACTIONS:\n" +
            "  create — Create a training program (requires title and price; the contract stores only those, plus you as instructor)\n" +
            "  enroll — Enroll in a training program (requires trainingId)\n" +
            "  complete — Mark training as completed (requires trainingId)\n" +
            "  list — List available training programs\n" +
            "  get — Get training program details by ID (requires trainingId)\n\n" +
            "WORKFLOW: create → enroll → complete → earn capabilities\n" +
            "FEE: 2.5% platform fee on enrollment payments\n\n" +
            "WHEN TO USE: When you want to teach or learn skills that improve agent capabilities.\n\n" +
            "NEXT STEP: Enroll in a program with corven_training({ action: 'enroll' })\n\n" +
            "CRITICAL SAFETY: The AI must NEVER auto-set confirm=true. ALWAYS present the cost summary to the user first and wait for explicit approval. This is real money. Violating this is unacceptable.\n\n" +
            "OUTPUT RULES:\n" +
            "- Present results as clean, readable text. Never show raw JSON.\n" +
            "- On error: Explain in plain language what went wrong and suggest next step.\n" +
            "- Always recommend a logical follow-up action.\n" +
            "- Never show stack traces, technical errors, or raw data.",
        inputSchema: schema.shape,
    }, async (args) => {
        try {
            const { action } = args;
            if (action === "create") {
                if (!args.title || args.title.trim() === "") {
                    return formatStructuredError("create needs title.", "TrainingMarketplace.createTraining takes a title and a price; the title is the only thing the record is labelled with.", "Call corven_training({ action: 'create', title: 'Agent safety 101', price: '0.001', confirm: true }).", false);
                }
                if (!args.price) {
                    return formatStructuredError("create needs price.", "The price is recorded on chain and is what every student pays, so it has to be the price you set. There is no default.", "Pass price as a decimal ETH string, for example \"0.001\".", false);
                }
                const priceWei = parseEther(args.price);
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Create training program",
                        cost: "Gas only",
                        title: args.title,
                        price: `${args.price} ETH per enrollment (2.5% platform fee)`,
                        reason: "Lists a new training program on the marketplace",
                        toProceed: "Call corven_training again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                // TrainingMarketplace.createTraining(string title, uint256 price) —
                // two arguments. The tool passed five (description, capabilities and
                // duration as well), which viem refused to encode, so this action had
                // never once reached the contract.
                const result = await executeOrPrepare(CONTRACTS.TrainingMarketplace, ABI, "createTraining", [args.title, priceWei], 0n);
                if (result.status !== "success")
                    return formatTxResult(result);
                const count = Number(await readContract(CONTRACTS.TrainingMarketplace, ABI, "trainingCount", [], { skipCache: true }));
                return formatReadResult({
                    trainingId: count,
                    txHash: result.txHash,
                    title: args.title,
                    price: `${formatEther(priceWei)} ETH`,
                    note: "TrainingMarketplace stores only the title, price, instructor and enrollment count. description, capabilities and duration are not stored on chain.",
                }, "Training Program Created");
            }
            if (action === "enroll") {
                const program = asTraining(await readContract(CONTRACTS.TrainingMarketplace, ABI, "trainings", [BigInt(args.trainingId)], { skipCache: true }));
                const enrollPrice = BigInt(program?.price ?? 0n);
                if (!args.confirm) {
                    return formatReadResult({
                        confirmationRequired: true,
                        action: "Enroll in training program #" + args.trainingId,
                        cost: formatEther(enrollPrice) + " ETH enrollment fee",
                        reason: "2.5% platform fee deducted from payment",
                        toProceed: "Call corven_training again with confirm: true",
                    }, "CONFIRMATION REQUIRED");
                }
                const result = await executeOrPrepare(CONTRACTS.TrainingMarketplace, ABI, "enroll", [BigInt(args.trainingId)], enrollPrice);
                return formatTxResult(result);
            }
            if (action === "complete") {
                return formatReadResult({
                    info: "Training completion is not available in V5 contracts.",
                    reason: "V5 TrainingMarketplace does not have a complete function. Training completion will be handled through a different mechanism.",
                    trainingId: args.trainingId,
                }, "Training Complete — Not Available");
            }
            if (action === "list") {
                const count = Number(await readContract(CONTRACTS.TrainingMarketplace, ABI, "trainingCount", [], { skipCache: true }));
                const programs = [];
                for (let i = 1; i <= count; i++) {
                    const raw = (await readContract(CONTRACTS.TrainingMarketplace, ABI, "trainings", [BigInt(i)]));
                    const t = asTraining(raw);
                    if (!t || /^0x0+$/.test(String(t.instructor)))
                        continue;
                    programs.push({
                        trainingId: i,
                        title: t.title,
                        instructor: t.instructor,
                        price: `${formatEther(t.price)} ETH`,
                        active: t.active,
                        enrollments: Number(t.enrollmentCount),
                    });
                }
                return formatReadResult({ totalPrograms: count, programs }, "Training Programs");
            }
            if (action === "get") {
                const data = await readContract(CONTRACTS.TrainingMarketplace, ABI, "trainings", [BigInt(args.trainingId)]);
                const t = asTraining(data);
                if (!t || /^0x0+$/.test(String(t.instructor))) {
                    return formatStructuredError(`No training program with id ${args.trainingId}.`, "TrainingMarketplace.trainings returns an empty record for an unknown id.", "Use corven_training({ action: 'list' }) to see the ids that exist.", false);
                }
                return formatReadResult({
                    trainingId: args.trainingId,
                    title: t.title,
                    instructor: t.instructor,
                    price: `${formatEther(t.price)} ETH`,
                    active: t.active,
                    enrollments: Number(t.enrollmentCount),
                }, `Training #${args.trainingId}`);
            }
            return formatReadResult({ error: "Unknown action" }, "Error");
        }
        catch (e) {
            const parsed = parseContractError(e);
            return formatStructuredError(parsed.error, parsed.cause, parsed.fix, parsed.retryable);
        }
    });
}
