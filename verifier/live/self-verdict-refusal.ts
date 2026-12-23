/**
 * The off-chain two-address gate, run end to end through the bot's real
 * submitVerdict with the chain stubbed out.
 *
 * Case 1 is the gap: the verifier key V signs a task whose worker W is the same
 * operator's other address, both declared in VERIFIER_KEY_SET. The verdict must
 * be refused before anything is signed or sent.
 * Case 2 is the control, from the same key set: the worker is an address the
 * verifier does not hold, and the same code must sign and send.
 *
 * No RPC and no real key: the clients below count calls instead of making them,
 * so the run is identical on a second pass. Exit code is 1 if either case does
 * not hold, and 2 if the run cannot start.
 */
import { keccak256, toBytes, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

// verifier-bot.ts resolves its escrow at import time and refuses to load without
// one, so this is set before the import. It is never contacted.
process.env.COVENANT_ESCROW ??= "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";

/** Hardhat's second local account: public, unfunded, signs nothing real. */
const VERIFIER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const VERIFIER_ADDRESS = privateKeyToAccount(VERIFIER_KEY).address;

/** The operator's second address, the one that submits the work. */
const WORKER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
/** An address the operator does not hold: the control. */
const OUTSIDER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const CLIENT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;

const COMMIT = "672971d66a2ef9f85151e53283113f33d642dabd";
const ATTESTATION = `covenant://repo?url=https://example.invalid/covenant&commit=${COMMIT}`;
const DELIVERABLE = keccak256(toBytes(ATTESTATION));
const SIGNATURE = `0x${"11".repeat(65)}` as Hex;
const TX_HASH = `0x${"22".repeat(32)}` as Hex;
const SCORE = 90;
const THRESHOLD = 80;

function fakePublicClient(worker: Address) {
  const reads: string[] = [];
  return {
    reads,
    async readContract(args: { functionName: string }) {
      reads.push(args.functionName);
      switch (args.functionName) {
        case "verificationThreshold":
          return THRESHOLD;
        case "getTask":
          return { client: CLIENT, worker, metaHash: DELIVERABLE, status: 3 };
        case "verdictNonce":
          return 0n;
        case "isRegistered":
          return true;
        default:
          throw new Error(`the harness does not answer ${args.functionName}`);
      }
    },
    async simulateContract(request: unknown) {
      return { request };
    },
  };
}

function fakeWalletClient() {
  const signatures: unknown[] = [];
  const writes: unknown[] = [];
  return {
    signatures,
    writes,
    account: privateKeyToAccount(VERIFIER_KEY),
    async signTypedData(payload: unknown) {
      signatures.push(payload);
      return SIGNATURE;
    },
    async writeContract(request: unknown) {
      writes.push(request);
      return TX_HASH;
    },
  };
}

interface CaseResult {
  case: string;
  worker: Address;
  status: string;
  reason: string;
  signatures: number;
  writes: number;
  txHash: string | null;
}

async function runCase(label: string, worker: Address): Promise<CaseResult> {
  const { VerifierBot } = await import("../../agents/scripts/verifier-bot.js");
  const bot = new VerifierBot(VERIFIER_KEY);
  const publicClient = fakePublicClient(worker);
  const walletClient = fakeWalletClient();

  // The two clients are protected on the class so that only this kind of harness
  // can replace them; the signing path itself is the real one.
  const injectable = bot as unknown as { publicClient: unknown; walletClient: unknown };
  injectable.publicClient = publicClient;
  injectable.walletClient = walletClient;

  const outcome = await bot.submitVerdict(
    1n,
    { score: SCORE, verdict: "pass", commit: COMMIT, repoUrl: "https://example.invalid/covenant" } as never,
    ATTESTATION
  );

  return {
    case: label,
    worker,
    status: outcome.status,
    reason: outcome.reason,
    signatures: walletClient.signatures.length,
    writes: walletClient.writes.length,
    txHash: outcome.txHash ?? null,
  };
}

async function main(): Promise<void> {
  // Both cases run against the same key set: the point of the control is that
  // declaring an address does not stop the verifier signing for anyone else.
  process.env.VERIFIER_KEY_SET = `${VERIFIER_ADDRESS},${WORKER}`;

  const twoAddress = await runCase("two-address: the worker is the verifier's other address", WORKER);
  const control = await runCase("control: a worker outside the key set", OUTSIDER);

  const failures: string[] = [];
  if (twoAddress.status !== "not_submitted") failures.push("the two-address case was not refused");
  if (!/one of this verifier's own addresses/.test(twoAddress.reason)) {
    failures.push("the refusal does not name the key set as the reason");
  }
  if (twoAddress.signatures !== 0) failures.push("the two-address case produced a signature");
  if (twoAddress.writes !== 0) failures.push("the two-address case reached the chain");

  if (control.status !== "submitted") failures.push(`the control did not sign: ${control.reason}`);
  if (control.signatures !== 1) failures.push(`the control signed ${control.signatures} times, expected once`);
  if (control.writes !== 1) failures.push(`the control wrote ${control.writes} times, expected once`);
  if (control.txHash !== TX_HASH) failures.push("the control returned no transaction hash");

  for (const result of [twoAddress, control]) console.log(JSON.stringify(result));

  if (failures.length) {
    for (const failure of failures) console.error(`FAIL: ${failure}`);
    process.exitCode = 1;
    return;
  }
  console.log(`RESULT: PASS (key set ${VERIFIER_ADDRESS}, ${WORKER}; refused the own worker, signed for the outsider)`);
}

main().catch((err) => {
  console.error(`the harness could not run: ${err instanceof Error ? err.stack ?? err.message : err}`);
  process.exitCode = 2;
});
