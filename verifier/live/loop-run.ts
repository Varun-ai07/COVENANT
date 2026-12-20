/**
 * The production event loop, running for real: the auto-verifier polls the
 * December escrow for TaskSubmitted, scores the attested commit, and signs.
 */
import { AutoVerifier } from "../../mcp/src/auto-verifier.js";

const key = (process.env.VERIFIER_PRIVATE_KEY ?? "").trim();
const loop = new AutoVerifier({
  privateKey: key.startsWith("0x") ? key : `0x${key}`,
  pollIntervalMs: 3000,
});
async function main() {
  await loop.start(3000);
  console.log(`[loop] running, poll 3000ms, escrow ${process.env.COVENANT_ESCROW_ADDRESS ?? "config default"}`);
  setInterval(() => {}, 1 << 30);
}

main().catch((err) => {
  console.error("[loop] failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
