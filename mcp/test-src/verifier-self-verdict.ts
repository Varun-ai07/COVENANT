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
  parseVerifierKeySet,
  verifierKeySet,
} from "../src/lib/verifier-key-set.js";

const here = dirname(fileURLToPath(import.meta.url));

const test = (name: string, fn: () => void) => {
  nodeTest(name, () => {
    fn();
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
    assert.match(src, /import \{ assertWorkerOutsideKeySet, verifierKeySet \} from "\.\.\/\.\.\/mcp\/src\/lib\/verifier-key-set\.js"/);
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
  assert.match(src, /import \{ assertWorkerOutsideKeySet, verifierKeySet \} from "\.\/lib\/verifier-key-set\.js"/);
  assert.doesNotMatch(src, /function parseVerifierKeySet|const VERIFIER_KEY_SET_ENV/);
  const check = src.indexOf("assertWorkerOutsideKeySet(");
  const sign = src.indexOf("signTypedData", check);
  assert.ok(check > 0, "check present");
  assert.ok(sign > check, "the key-set check sits before the signature");
});

test("the key set is read from the environment variable the docs name", () => {
  assert.equal(VERIFIER_KEY_SET_ENV, "VERIFIER_KEY_SET");
});
