/**
 * Live negative, run against the December Base Sepolia deployment.
 *
 * Task 6 on escrow 0x1764F36fe6b1181e168A8691E5fc2048Fa634B61 was created
 * (0x6743bdda9206f12d504abe47a00c7bf9e09c8f12d3291f5af4c06f93dc83f751) with
 * worker 0xf5eB6502F034c9424A7C1B72578F73C9d3aD82B3, which CovenantIdentity
 * 0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf does not know, and submitted
 * (0xadb2835d71822fb7153b3b039c0dcced26aa01f38b8620ce1b911b50c27e0572).
 * The worker here is one the bot must not sign for. The bot's real submitVerdict is called with a
 * passing score and the verifier key set; it must refuse before signing, for the
 * registration reason, and nothing may reach the chain.
 */
import { PremiumVerifierBot } from "../../agents/scripts/verifier-bot.js";

async function main() {
  const key = (process.env.VERIFIER_PRIVATE_KEY ?? "").trim();
  const bot = new PremiumVerifierBot(
    (key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`,
    ["0x4749061B29e437D28B56fC7292DeF3276E7C1aF1"]
  );
  const outcome = await bot.submitVerdict(6n, { score: 99, verdict: "pass" } as never);
  console.log("OUTCOME:", JSON.stringify(outcome, null, 2));
}

main().catch((err) => {
  console.log("THREW:", err instanceof Error ? err.message : err);
});
