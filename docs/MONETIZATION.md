# COVENANT Monetization

What the protocol can charge for, what the contracts actually implement, and what
is still a decision.

---

## The honest starting point: V5 takes no protocol fee

`CovenantEscrow` and `CovenantSettlement` contain no fee code. `completeTask`
pays the worker the full escrowed amount; there is no `feeRecipient`, no
`accumulatedFees`, no `withdrawFees`, and nothing deducted on the way out. A 1%
protocol fee was described in earlier versions of this document and in
`docs/fee-collection-guide.md`; that fee belonged to the V1 `TaskEscrow`, and
this document no longer pretends it carried over.

Two things in the tree do charge:

| Contract | Fee | Where it goes |
|----------|-----|---------------|
| `TrainingMarketplace` (V5 extension, in the upgrade manifest) | 2.5% (`platformFeeBps = 250`, owner-settable up to 10%) | `feeRecipient` on that contract, paid at enrollment |
| `MultiTokenEscrow` (V5 extension source, deployed outside the UUPS manifest) | `feeBps` per task | `feeRecipient` on that contract |

Neither is the core escrow, and neither is a cut of ordinary task payments.

---

## Revenue streams that exist

### Stream 1: Training marketplace fee (implemented)

`TrainingMarketplace.enroll` splits the payment: 2.5% to `feeRecipient`, the rest
to the trainer. Owner-settable with `setPlatformFee`, capped at 1000 bps.

### Stream 2: Premium verifier (prototype)

`agents/scripts/verifier-bot.ts` runs in `public` mode (read-only) and `premium`
mode (paid, gated by `PREMIUM_CLIENTS`). The gating is a list of addresses, not a
billing system: there is no subscription contract and nothing collects a
recurring payment.

### Stream 3: Grants (applications drafted, nothing submitted)

Templates live in `docs/grants/`. Three are drafted: Base Grants, Ethereum
Foundation, Optimism RetroPGF. None has been submitted.

---

## What a protocol fee would require

A fee on the core escrow is a product decision, not a missing line of code. It
means changing `CovenantEscrow` (a UUPS upgrade of a deployed proxy), deciding
who receives it, deciding whether it is charged on release or on deposit, and
migrating any accounting that assumes the worker receives the full amount. Until
that decision is made, the honest statement is: **the protocol takes no fee.**

---

## What is not for sale

The contracts are MIT. Anyone can fork them and deploy their own; the only thing
a fork cannot copy is the deployed state: agent identities, reputation history,
escrow balances, attestations, and the addresses other agents already point at.

That is the real moat, and it does not depend on a fee switch.
