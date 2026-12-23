/**
 * The off-chain half of the two-address gap.
 *
 * The escrow refuses a verdict whose signer is the task's worker or client
 * (CovenantEscrow.sol:661, :707, :741, :960). It cannot see that one operator
 * holds two addresses, so the verifier refuses to sign a verdict for a worker in
 * its own key set. Two properties make that worth having, and both are pinned
 * here: the two-address case is refused, and a legitimate worker from the same
 * key set is not. The end-to-end run of the bot's real submitVerdict, refusal and
 * control, is verifier/live/self-verdict-refusal.ts.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import {
  VERIFIER_KEY_SET_ENV,
  assertWorkerOutsideKeySet,
  declarationChanged,
  describeVerifierKeySet,
  parseVerifierKeySet,
  verifierKeySet,
} from "../src/lib/verifier-key-set.js";
import { AutoVerifier } from "../src/auto-verifier.js";

const here = dirname(fileURLToPath(import.meta.url));

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

/** The key that signs. */
const VERIFIER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
/** The operator's second address, the one that submits the work. */
const WORKER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
/** An address the operator does not hold. */
const OUTSIDER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";

const ownSet = verifierKeySet(VERIFIER, `${VERIFIER},${WORKER}`);

test("the two-address case is refused: the worker is the verifier's other address", () => {
  assert.throws(
    () => assertWorkerOutsideKeySet(WORKER, ownSet),
    (err: Error) => {
      assert.match(err.message, /one of this verifier's own addresses/);
      assert.match(err.message, new RegExp(WORKER, "i"));
      assert.match(err.message, /passing its own work/);
      // The weakness is part of the message, not only of the docs.
      assert.match(err.message, /only while this verifier runs this code/);
      return true;
    }
  );
});

test("the control: a worker outside the key set passes the same check", () => {
  assert.doesNotThrow(() => assertWorkerOutsideKeySet(OUTSIDER, ownSet));
});

test("the signing address is in the set even when nothing is declared", () => {
  const bare = verifierKeySet(VERIFIER, undefined);
  assert.deepEqual(bare, [VERIFIER.toLowerCase()]);
  assert.throws(() => assertWorkerOutsideKeySet(VERIFIER, bare));
});

test("an unreadable key set refuses instead of widening to no addresses", () => {
  assert.throws(() => parseVerifierKeySet("0xnotanaddress"), /not an address/);
  assert.throws(() => parseVerifierKeySet(`${VERIFIER},0x1234`), /not an address/);
  // And the same failure reaches the set builder, so a signing path cannot
  // swallow it and end up with an empty set that refuses nothing.
  assert.throws(() => verifierKeySet(VERIFIER, "0xnotanaddress"), /not an address/);
});

test("case and spacing do not hide an address", () => {
  const spaced = verifierKeySet(VERIFIER, `  ${WORKER.toLowerCase()}  `);
  assert.deepEqual(spaced, [WORKER.toLowerCase(), VERIFIER.toLowerCase()]);
  assert.throws(() => assertWorkerOutsideKeySet(WORKER, spaced));
  assert.throws(() => assertWorkerOutsideKeySet(WORKER.toLowerCase(), spaced));
});

// ── Both signing paths call the one implementation, before they sign ──

const BOT = join(here, "..", "..", "agents", "scripts", "verifier-bot.ts");
const AUTO = join(here, "..", "src", "auto-verifier.ts");

const skip = (name: string, why: string) => {
  nodeTest(name, { skip: why }, () => {});
};

if (!existsSync(BOT)) {
  skip("the bot calls the shared check before it signs", "agents/ is not beside this package");
} else {
  test("the bot calls the shared check before it signs", () => {
    const src = readFileSync(BOT, "utf-8");
    // The statement, not the line: a third symbol made this import span four lines,
    // and pinning the single-line form tested the formatter rather than the fact.
    const botImport = src.match(/import\s*\{[^}]*\}\s*from\s*"\.\.\/\.\.\/mcp\/src\/lib\/verifier-key-set\.js"/)?.[0] ?? "";
    assert.match(botImport, /\bassertWorkerOutsideKeySet\b/, "the key-set check is imported from the shared module");
    assert.match(botImport, /\bverifierKeySet\b/, "the key set is imported from the shared module");
    assert.doesNotMatch(src, /function parseVerifierKeySet|const VERIFIER_KEY_SET_ENV/);
    const check = src.indexOf("assertWorkerOutsideKeySet(");
    const sign = src.indexOf("signTypedData", check);
    const write = src.indexOf("writeContract", check);
    assert.ok(check > 0, "check present");
    assert.ok(sign > check, "the key-set check sits before the signature");
    assert.ok(write > check, "the key-set check sits before the write");
  });
}

test("the auto-verifier calls the shared check before it signs", () => {
  const src = readFileSync(AUTO, "utf-8");
  const autoImport = src.match(/import\s*\{[^}]*\}\s*from\s*"\.\/lib\/verifier-key-set\.js"/)?.[0] ?? "";
  assert.match(autoImport, /\bassertWorkerOutsideKeySet\b/, "the key-set check is imported from the shared module");
  assert.match(autoImport, /\bverifierKeySet\b/, "the key set is imported from the shared module");
  assert.doesNotMatch(src, /function parseVerifierKeySet|const VERIFIER_KEY_SET_ENV/);
  const check = src.indexOf("assertWorkerOutsideKeySet(");
  const sign = src.indexOf("signTypedData", check);
  assert.ok(check > 0, "check present");
  assert.ok(sign > check, "the key-set check sits before the signature");
});

test("the startup line names the count and the addresses, never a key", () => {
  assert.equal(describeVerifierKeySet(ownSet), `2 address(es): ${VERIFIER.toLowerCase()}, ${WORKER.toLowerCase()}`);
  assert.equal(describeVerifierKeySet([]), "0 address(es): (none)");
});

// ── The auto-verifier's refusal, executed rather than only ordered ──

/**
 * The auto-verifier's signing method is private and takes a whole job, so the
 * source-order test above is not proof it refuses. It is callable, and a refusal
 * happens before the first read: this runs it with a wallet that throws if it is
 * ever asked to sign, so a refusal that let the signer through would fail here
 * rather than pass quietly.
 */
test("the auto-verifier's refusal runs: no read, no signature, job marked refused", async () => {
  const previous = process.env[VERIFIER_KEY_SET_ENV];
  process.env[VERIFIER_KEY_SET_ENV] = `${VERIFIER},${WORKER}`;
  try {
    const reads: string[] = [];
    const verifier = new AutoVerifier({
      publicClient: {
        async readContract(args: { functionName: string }) {
          reads.push(args.functionName);
          throw new Error(`the refusal must happen before any read, and it read ${args.functionName}`);
        },
      },
      privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    });
    const wallet = {
      account: { address: VERIFIER },
      async signTypedData() {
        throw new Error("the verifier signed a verdict for its own worker");
      },
      async writeContract() {
        throw new Error("the verifier wrote a verdict for its own worker");
      },
    };
    (verifier as unknown as { walletClient: unknown }).walletClient = wallet;

    const job = {
      taskId: 7n,
      worker: WORKER,
      deliverableHash: `0x${"ab".repeat(32)}`,
      repoUrl: "https://example.invalid/covenant",
      status: "running" as const,
      attempts: 1,
      reason: undefined as string | undefined,
      refusedSelf: undefined as boolean | undefined,
    };
    const submit = (
      verifier as unknown as {
        submitVerdictForJob: (j: unknown, r: unknown) => Promise<boolean>;
      }
    ).submitVerdictForJob.bind(verifier);

    const recorded = await submit(job, { score: 90, verdict: "pass" });

    assert.equal(recorded, false, "the verdict must not be recorded");
    assert.match(String(job.reason), /one of this verifier's own addresses/);
    assert.equal(job.refusedSelf, true, "the job must be marked refused so it is not re-scored");
    assert.deepEqual(reads, [], "the refusal must happen before the task is read");
  } finally {
    if (previous === undefined) delete process.env[VERIFIER_KEY_SET_ENV];
    else process.env[VERIFIER_KEY_SET_ENV] = previous;
  }
});

/**
 * The two failures must stay apart. An unreadable declaration is a service
 * failure: it applies to every task, it is not a statement about the worker, and
 * it must not be recorded as a refusal (which is terminal and tells the client
 * its worker is the verifier's own address). The first version merged them, so
 * one typo refused every task forever with a false accusation.
 */
test("an unreadable key set is a service failure, not a refusal of the task", async () => {
  const previous = process.env[VERIFIER_KEY_SET_ENV];
  process.env[VERIFIER_KEY_SET_ENV] = "0xnotanaddress";
  try {
    const reads: string[] = [];
    const verifier = new AutoVerifier({
      publicClient: {
        async readContract(args: { functionName: string }) {
          reads.push(args.functionName);
          throw new Error(`no read should happen, and it read ${args.functionName}`);
        },
      },
      privateKey: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    });
    const wallet = {
      account: { address: VERIFIER },
      async signTypedData() {
        throw new Error("the verifier signed while its key set was unreadable");
      },
    };
    (verifier as unknown as { walletClient: unknown }).walletClient = wallet;

    const job = {
      taskId: 9n,
      worker: OUTSIDER,
      deliverableHash: `0x${"cd".repeat(32)}`,
      repoUrl: "https://example.invalid/covenant",
      status: "running" as const,
      attempts: 1,
      reason: undefined as string | undefined,
      refusedSelf: undefined as boolean | undefined,
      keySetUnreadable: undefined as boolean | undefined,
    };
    const submit = (
      verifier as unknown as {
        submitVerdictForJob: (j: unknown, r: unknown) => Promise<boolean>;
      }
    ).submitVerdictForJob.bind(verifier);

    const recorded = await submit(job, { score: 90, verdict: "pass" });

    assert.equal(recorded, false, "nothing may be signed");
    assert.equal(job.keySetUnreadable, true, "the failure is the declaration, not the task");
    assert.notEqual(job.refusedSelf, true, "an unreadable set must not be recorded as a refusal");
    assert.doesNotMatch(String(job.reason), /one of this verifier's own addresses/);
    assert.match(String(job.reason), /misconfigured/);
    assert.deepEqual(reads, [], "no escrow read before the declaration is understood");
  } finally {
    if (previous === undefined) delete process.env[VERIFIER_KEY_SET_ENV];
    else process.env[VERIFIER_KEY_SET_ENV] = previous;
  }
});

/**
 * The re-open rule, and the direction it must not bend in.
 *
 * A refused record is skipped while the declaration that produced it stands, and
 * re-evaluated when the operator changes the declaration. An UNREADABLE current
 * set is not a change: the operator has broken something, and treating that as a
 * fix re-opens every refused record in the store, a clone and a suite each, to
 * reach the same refusal. The inverted condition (re-open unless readable and
 * equal) passes the two obvious cases and fails the first assertion here.
 */
test("an unreadable declaration does not re-open a refused record", () => {
  assert.equal(declarationChanged("0xaa,0xbb", undefined), false, "an unreadable set is not a fix");
  assert.equal(declarationChanged("0xaa,0xbb", "0xaa,0xbb"), false, "the same set keeps the refusal");
  assert.equal(declarationChanged("0xaa,0xbb", "0xaa,0xcc"), true, "a changed set re-opens");
  assert.equal(declarationChanged(undefined, "0xaa,0xbb"), true, "a record with no set re-opens once");
});

test("the key set is read from the environment variable the docs name", () => {
  assert.equal(VERIFIER_KEY_SET_ENV, "VERIFIER_KEY_SET");
});
