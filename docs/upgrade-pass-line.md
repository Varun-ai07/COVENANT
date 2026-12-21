# Upgrading the escrow to the pass line (PASS_SCORE = 80)

This note is for whoever executes the escrow upgrade. It sits next to
`migratePassLine()` in `CovenantEscrow.sol`, and it is the thing to read before the
Safe transaction is signed.

## What changed

The escrow's release gate is no longer a settable threshold. It is `PASS_SCORE`,
which is 80 — the verifier's own `PASS_BAND_MIN` (`mcp/src/lib/verify.ts`). A score
of 80 or more releases; anything below does not, whoever relays the verdict and
whatever bar was in force when it was recorded.

`verificationThreshold` is still stored, still readable, and `setVerificationThreshold`
still exists, but it accepts only `PASS_SCORE`. The stored value is now a record of
the policy, not an input to it.

## The upgrade transaction

One Safe transaction, not two:

```
CovenantEscrow(<proxy>).upgradeToAndCall(<new impl>, migratePassLine())
```

`migratePassLine()` is the init data, so the proxy upgrades and then runs the
migration as itself — the `onlyOwner` check sees the proxy owner, which is the Safe.
There is no window in which the new code is live with the old bar, and no second
proposal for anyone to forget.

`scripts/upgrade-escrow-pass-line.cjs` prints the exact calldata in plan mode and
only deploys and describes the Safe call with `--send`. If the upgrade has already
been proposed as `upgradeToAndCall(impl, "0x")`, replace it before it is signed:
a separate `migratePassLine` transaction afterwards is the window this removes.

## Verdicts recorded below the pass line

**A verdict recorded below 80 will not release until it is re-scored.** That
includes every verdict recorded on the live proxy today, because the proxy stored a
bar of 70 and a 75 was a pass under it. After the upgrade a 75 is not a pass: the
escrow refuses it with `NoPassingVerdict` and the task stays `Submitted`.

This is deliberate. The alternative — a verdict keeps the bar it was judged
against — reopens the hole the pass line closes: an owner could set the bar to 30
and a 35 that the verifier calls a failure would pay out. The pass line is
absolute.

The way out is the re-score path, and it works today:

1. The task stays `Submitted`; nothing is stranded and no deadline applies to
   `submitVerdict`.
2. The verifier re-scores the deliverable from the attestation in the submission
   log and submits a fresh verdict at 80 or above with a higher nonce.
3. The escrow releases. `hasPassingVerdict` is true, `completeTask` pays the
   worker, and the escrow empties.

The auto-verifier takes that path on its own: `verdictDecision` judges a recorded
verdict against `max(recordedThreshold, VERDICT_THRESHOLD)`, so a 75 recorded at 70
is not "passing" to it and it records the new score rather than keeping the old one.

Proved on a local chain, in `contracts/scripts/prove-money-fixes.cjs`:

```
STATE  stuck task   status=Submitted  score=75 at threshold 70  hasPassingVerdict=false
PROBE  completeTask on the below-line record  reverted NoPassingVerdict
STATE  verdictDecision(recorded 75, threshold 70, next 85)  record
STATE  after the re-score  hasPassingVerdict=true
TX     completeTask after re-score  0xc4b0f520...
STATE  worker paid 0.5  escrowBalance=0.0
```

## Tool layer

`corven_task` says the same thing in words when it meets this state: the `verify`
and `claim` actions return "recorded below the pass line of 80 ... re-score the
deliverable", and the `verdict` action's `next` field names the re-score rather
than leaving a client to read a bare revert.

## ABIs

`npm run sync-abis` in `contracts/`, then `node scripts/check-abis.mjs`. The new
surface (`PASS_SCORE`, `migratePassLine`, `verifierEpoch`, `verdictEpoch`,
`openDisputeOfTask`, `ThresholdOutOfBand`, `DisputeAlreadyFiled`) has to reach all
five locations or a client decodes a named revert as "unknown custom error" — which
is exactly what a client saw before the resync.
