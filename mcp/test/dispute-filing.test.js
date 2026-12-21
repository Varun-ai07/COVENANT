/**
 * A dispute is two transactions, and the report must say which ones landed.
 *
 * corven_task action 'dispute' freezes the escrow (CovenantEscrow.disputeTask) and
 * then files with the arbiter (CovenantArbitration.createDispute). Two transactions
 * cannot be atomic, so the half-done state is reachable: escrow frozen, arbiter
 * unaware. That state must never read as success - a user who believes they
 * disputed leaves the money frozen with no ruling coming - and the full state must
 * name the dispute id, because that is what the arbiter and the parties act on.
 */
import assert from "node:assert/strict";
import { disputeOutcome } from "../src/tools/corven-task.js";
import { test as nodeTest } from "node:test";

const test = (name, fn) => {
  nodeTest(name, async () => {
    await fn();
  });
};

const base = {
  taskId: "7",
  freezeHash: "0xfreeze",
  fileHash: "0xfile",
  fileStatus: "success",
  fileError: null,
  disputeId: 3,
};

test("both transactions landed: filed, with the dispute id the arbiter will rule on", () => {
  const out = disputeOutcome(base);
  assert.equal(out.filed, true);
  assert.equal(out.result.disputeId, "3");
  assert.equal(out.result.freezeTx, "0xfreeze");
  assert.equal(out.result.fileTx, "0xfile");
  assert.match(out.title, /Dispute filed/);
});

test("the freeze landed and the filing reverted: not success, and it says the task is frozen", () => {
  const out = disputeOutcome({ ...base, fileHash: null, fileStatus: "failed", disputeId: null, fileError: "reverted" });
  assert.equal(out.filed, false);
  assert.equal(out.result, null);
  assert.match(out.title, /FROZEN but the dispute was NOT filed/);
  assert.match(out.reason, /0xfreeze/);
  assert.match(out.reason, /No dispute id exists/);
  assert.match(out.next, /corven_arbitration/);
  assert.match(out.next, /Do not run corven_task dispute again/);
});

test("a receipt that is not success is not a filing, whatever the hash is", () => {
  const out = disputeOutcome({ ...base, fileStatus: "error", disputeId: null });
  assert.equal(out.filed, false);
});

test("no dispute id means nothing to settle, so it is not a filing", () => {
  const out = disputeOutcome({ ...base, disputeId: null });
  assert.equal(out.filed, false);
  assert.match(out.title, /NOT filed/);
});

test("a wallet that cannot write is reported as the half-done state, not a success", () => {
  const out = disputeOutcome({
    ...base,
    fileHash: null,
    fileStatus: null,
    disputeId: null,
    fileError: "Wallet required for dispute filing",
  });
  assert.equal(out.filed, false);
  assert.match(out.reason, /Wallet required for dispute filing/);
});
