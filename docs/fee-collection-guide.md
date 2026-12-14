# Fee collection on COVENANT

There are no protocol fees to collect on the V5 deployment. This page says what
exists, what used to exist, and where the difference is.

## V5: nothing to collect

`CovenantEscrow` and `CovenantSettlement` have no fee mechanism:

- no `feeRecipient` and no setter for one
- no `accumulatedFees` accumulator
- no `withdrawFees`
- `completeTask` transfers the full escrowed amount to the worker

So there is no script to run, no address to set and no balance to withdraw. If
you are looking for the `set-fee-recipient.cjs` and `withdraw-fees-safe.cjs`
scripts this guide used to reference: they are not in the repository, because the
contracts they drove are not the deployed ones.

## Where a fee does exist

| Contract | Fee | Read it | Change it |
|----------|-----|---------|-----------|
| `TrainingMarketplace` (0x9A34ea8a30eD68c18b4Eb51B80916B90a7118f3D) | 2.5% of each enrollment | `platformFeeBps()` | `setPlatformFee(bps)` by the owner, max 1000 |
| `MultiTokenEscrow` (0x1930240Ab0c6D6a2d42733a4715067F355761DC1) | `feeBps` per task | `feeBps()` | owner-set at initialize |

Both pay to that contract's own `feeRecipient`. Neither touches ordinary escrow
tasks.

## The V1 escrow did have a fee

`contracts/contracts/TaskEscrow.sol` is the V1 contract, still deployed at
0x787a26f68536A53D9DB5De63a79Ef21ACA24F71C. It has `feeRecipient`,
`accumulatedFees` and `withdrawFees`, and its `completeTask` deducts a basis-point
fee before paying the worker. Anything still pointed at that contract pays that
fee. Nothing in the V5 path does.

## If a protocol fee is added

It would be a `CovenantEscrow` upgrade plus a decision about who receives it and
when it is charged. Until that happens, any document, prompt or tool text that
quotes a 1% protocol fee is wrong, and should say the protocol takes no fee.
