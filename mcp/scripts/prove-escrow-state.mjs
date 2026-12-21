#!/usr/bin/env node
/**
 * Read the escrow's real state through the tool layer, in both of its states.
 *
 * Two things are proven here, against Base Sepolia rather than against a mock:
 *
 *   A. The watcher decodes an attestation that is actually on chain. It builds its
 *      subscriptions the way the server does, fetches the log the escrow emitted, and
 *      prints the fields it recovered. Before this change the watcher did not
 *      subscribe to SubmissionAttested at all, so this log was invisible to it.
 *
 *   B. getVerdict reads correctly against the proxy as it is deployed (five words,
 *      no signer) and against the implementation queued in the Safe at nonce 7 (six
 *      words, signer present). The same call through the shipped six-field ABI is
 *      shown failing, which is what every getVerdict path did before this change.
 *
 * Usage: node mcp/scripts/prove-escrow-state.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, decodeFunctionResult, http, encodeFunctionData } from "viem";
import { buildSubscriptions, decodeLogForSubscription } from "../dist/lib/event-watcher.js";
import { VERDICT_RECORD_ABI, decodeVerdictRecord } from "../dist/lib/verdict-record.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const RPC = process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org";
const ESCROW = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";
const QUEUED_ESCROW_IMPL = "0xfa8244f8253bc18ed115bb8d11cc8a64015ae73e";
const ATTESTATION_BLOCK = 74276394n; // first SubmissionAttested on the upgraded escrow
const VERDICT_TASK = 31n; // a task with a passing verdict recorded

const client = createPublicClient({ transport: http(RPC, { timeout: 20000 }) });
const escrowAbi = JSON.parse(readFileSync(join(HERE, "..", "src", "abis", "CovenantEscrow.json"), "utf8")).abi;

const line = (label, value) => console.log(`  ${label.padEnd(18)} ${value}`);

// ─── A. a real attestation, decoded by the watcher ──────────────────────────

const attestation = buildSubscriptions().find((s) => s.name === "SubmissionAttested");
if (!attestation) throw new Error("the watcher does not subscribe to SubmissionAttested");

const logs = await client.getLogs({
  address: ESCROW,
  fromBlock: ATTESTATION_BLOCK,
  toBlock: ATTESTATION_BLOCK,
});

console.log(`\nA. SubmissionAttested at block ${ATTESTATION_BLOCK} (${logs.length} log(s) in the block)`);

for (const log of logs) {
  const event = decodeLogForSubscription(
    {
      address: log.address,
      topics: log.topics,
      data: log.data,
      blockNumber: log.blockNumber,
      transactionHash: log.transactionHash,
      logIndex: log.logIndex,
    },
    attestation,
  );
  if (!event) continue;
  console.log(`  decoded as        ${event.eventName} on ${event.contract}`);
  line("transaction", event.transactionHash);
  line("block", event.blockNumber.toString());
  line("taskId", String(event.args.taskId));
  line("worker", String(event.args.worker));
  line("attestationHash", String(event.args.attestationHash));
  line("repoUrl", String(event.args.repoUrl));
  line("path", String(event.args.path));
  line("attestation bytes", `${(String(event.args.attestation).length - 2) / 2} bytes`);
  line("workerSignature", `${(String(event.args.workerSignature).length - 2) / 2} bytes`);
}

// ─── B. getVerdict, before and after, in both states ────────────────────────

const calldata = encodeFunctionData({
  abi: VERDICT_RECORD_ABI,
  functionName: "getVerdict",
  args: [VERDICT_TASK],
});

console.log(`\nB. getVerdict(${VERDICT_TASK})`);

const live = await client.call({ to: ESCROW, data: calldata });
const liveWords = ((live.data ?? "0x").length - 2) / 64;
line("live proxy words", liveWords);
const liveRecord = decodeVerdictRecord((live.data ?? "0x"));
line("score / threshold", `${liveRecord.score} / ${liveRecord.threshold}`);
line("deliverableHash", liveRecord.deliverableHash);
line("signer", String(liveRecord.signer));

// the shape the shipped ABI declares, which is what the tool layer used to call
const shipped = escrowAbi.find((e) => e.type === "function" && e.name === "getVerdict");
try {
  decodeFunctionResult({ abi: [shipped], functionName: "getVerdict", data: (live.data ?? "0x") });
  line("six-field ABI", "decoded (unexpected)");
} catch (error) {
  line("six-field ABI", `THROWS: ${error.shortMessage ?? error.message}`);
}

// the queued implementation, run at the proxy address so it reads the proxy's storage
const queuedCode = await client.getCode({ address: QUEUED_ESCROW_IMPL });
const queued = await client.call({
  to: ESCROW,
  data: calldata,
  stateOverride: [{ address: ESCROW, code: queuedCode }],
});
const queuedWords = ((queued.data ?? "0x").length - 2) / 64;
line("queued impl words", queuedWords);
const queuedRecord = decodeVerdictRecord((queued.data ?? "0x"));
line("score / threshold", `${queuedRecord.score} / ${queuedRecord.threshold}`);
line("signer", String(queuedRecord.signer));

const bothAgree =
  liveRecord.score === queuedRecord.score &&
  liveRecord.deliverableHash === queuedRecord.deliverableHash &&
  liveRecord.threshold === queuedRecord.threshold;
line("same verdict", bothAgree ? "yes, only the arity differs" : "NO");
