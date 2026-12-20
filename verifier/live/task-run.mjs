/**
 * Create and submit a task whose worker is the verifier's own registered,
 * staked address, with the signed attestation the upgraded escrow requires.
 */
import { createAndSubmit, signer } from "./lib/escrow.mjs";

const repoUrl = process.env.REPO_URL ?? "https://github.com/pallets/itsdangerous";
const commit = process.env.REPO_COMMIT ?? "672971d66a2ef9f85151e53283113f33d642dabd";
const asWorker = process.env.CLIENT === "deployer" ? "deployer" : "verifier";

async function main() {
  const client = signer(asWorker);
  const worker = signer("verifier");
  const r = await createAndSubmit({ client, worker, repoUrl, commit });
  console.log(`task ${r.taskId} client ${client.address} worker ${worker.address}`);
  console.log(`createTask ${r.createTx}`);
  console.log(`submitWork ${r.submitTx}`);
  console.log(`attestation ${r.attestation}`);
}

main().catch((e) => { console.error("failed:", e.shortMessage ?? e.message); process.exitCode = 1; });
