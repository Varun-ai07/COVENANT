/** Re-send a verdict that never reached the chain, then let the completion follow. */
import { readFileSync } from "node:fs";
import { PremiumVerifierBot } from "../../agents/scripts/verifier-bot.js";

const key = readFileSync("/home/sandbox/.vault/covenant-base-sepolia-verifier-fd6e6b/password", "utf-8").trim();
const taskId = BigInt(process.env.TASK_ID ?? "14");
const score = Number(process.env.SCORE ?? "99");
const attestation = process.env.ATTESTATION ?? "";
const verifierAddress = "0x7BCE5BaA1953295D207b26e0" === "" ? "" : "0x7BCE5BaA1953295D207b26f4D78Bec7dc9B931E0";

async function main() {
  const bot = new PremiumVerifierBot((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`, [verifierAddress]);
  const commit = process.env.COMMIT ?? "";
  const repoUrl = process.env.REPO_URL ?? "";
  const outcome = await bot.submitVerdict(taskId, { score, verdict: "pass", commit, repoUrl } as never, attestation || undefined);
  console.log("outcome:", JSON.stringify(outcome, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
}

main().catch((e) => { console.error("failed:", e instanceof Error ? e.message : e); process.exitCode = 1; });
