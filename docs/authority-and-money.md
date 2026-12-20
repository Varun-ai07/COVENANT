# Who can move escrowed money

This note records what each privileged key in a COVENANT deployment can do to
someone else's money. It exists because the answer for the current Base Sepolia
deployment is "one key can do a lot", and that has to be written down rather
than assumed away.

State as of the Base Sepolia deployment recorded in
`contracts/v5/deployed-addresses.baseSepolia.json`.

Which deployment this covers: the December deployment, whose escrow proxy is
`0x1764F36fe6b1181e168A8691E5fc2048Fa634B61`. The June deployment still exists
and is separate: its escrow is `0x130e2027eB57C427Bf63E2B06d35B10CB20C4b77`, it
has its own owner and its own tasks, and nothing in this document, including the
Safe migration, applies to it. Two live deployments with different owners is
exactly the thing to get wrong later, so: if an address below is not one of the
thirteen in the December record, this document does not describe it.

## Roles

| Role | Holder on Base Sepolia | How it is set |
| --- | --- | --- |
| Proxy owner (all 13 proxies) | Safe `0xfC321C45B9705F87e4079C9F40c6D0122A2E20CF`, 2-of-3 | transferred from the deployer EOA on 20 Dec |
| Arbiter | `0xf5eB6502F034c9424A7C1B72578F73C9d3aD82B3` (separate key, rotated from the deployer) | `CovenantArbitration.setArbiter`, `onlyOwner` |
| Verifier | `0x7BCE5BaA1953295D207b26f4D78Bec7dc9B931E0` | `CovenantEscrow.setVerifier`, `onlyOwner` |
| Client / worker | whoever opens and takes a task | — |

## What the arbiter can do

`submitRuling(disputeId, ruling, splitBps, signature)` requires both
`msg.sender == arbiter` and a signature recovering to `arbiter`. `splitBps` is a
`uint16` accepted over the whole range `0..10000`, so the arbiter chooses the
split of the disputed task's escrow with no bound in either direction.

`settleDispute` is permissionless: once a ruling exists, anyone can call it, and
it hands the split to `CovenantEscrow.settleDisputedTask`, which pays the client
and the worker and closes the task.

Consequences:

- A rogue arbiter can send 100% of a disputed escrow to the worker, or 0% to
  the worker, on any task that reaches `Disputed`. It cannot reach the money on
  an undisputed task: a normal release needs the client's approval and the
  verifier's verdict.
- The arbiter cannot pay itself directly. `settleDisputedTask` refuses
  `msg.sender == task.client || msg.sender == task.worker`, and the arbiter is
  never `msg.sender` there. But the rule does not stop it awarding everything to
  a party it controls, so an arbiter that is also, say, the worker on a task it
  disputed takes the whole escrow. A single arbiter EOA is therefore enough to
  drain any disputed escrow to an accomplice.
- Refusing to rule is also a power: the task stays `Disputed` and its escrow
  stays locked. After `disputeVoidWindow` (default 14 days) anyone can void the
  dispute, which returns both stakes, but the escrow itself still has to be
  settled by the escrow owner.
- The arbiter, or the owner, can void a dispute once the task has left
  `Disputed` by another route.

## The owner is a Safe now

On 20 Dec the deployer EOA `0x4749061B29e437D28B56fC7292DeF3276E7C1aF1` transferred ownership of
all 13 proxies to the Safe `0xfC321C45B9705F87e4079C9F40c6D0122A2E20CF`, a 2-of-3
with three fresh signer keys that are none of the deployer and not the arbiter.
The Safe was proven able to act before the deployer lost the ability: it
executed `pause`+`unpause` on escrow and `setArbiter` on arbitration, and after
the handover the deployer's `pause()` and `transferOwnership()` both revert with
`Ownable: caller is not the owner`. The deployer key now holds no authority over
any proxy: it cannot settle a dispute, upgrade, pause or reclaim ownership.
`deploy-full.cjs` takes `OWNER_ADDRESS` and hands every proxy over at the end of
a deployment, asserting each new owner, so a fresh deployment does not stay under
one key either.

## What the proxy owner can do

The owner outranks the arbiter on money:

- `CovenantEscrow.settleDisputedTask` is callable by `authorizedArbitration`
  **or the owner**, with any `clientBps`. The owner can settle any disputed task
  unilaterally, without a ruling.
- Every proxy is UUPS with `_authorizeUpgrade` gated on `onlyOwner`. The owner
  can replace the code behind any address, including escrow and arbitration.
- `pause()` / `unpause()` are `onlyOwner`, and escrow transfers are
  `whenNotPaused`.
- `emergencyWithdraw` is `onlyOwner`, bounded to the balance that is not
  accounted for as escrow (the surplus rule), so it cannot take user escrow
  directly — but an upgrade can.

So with a single EOA as owner, that one key is the real custodian: it can settle
disputes, rewrite the contracts, and stop withdrawals. Rotating the arbiter to a
separate key separates dispute rulings from the deployer, and that is worth
having, but it does not by itself make the deployment safe for other people's
money.

## What real money requires

1. **Owner = multisig.** Transfer ownership of every proxy to a Safe (or
   equivalent) with a threshold of at least 2, and remove the deployer EOA as
   sole owner. This is the change that matters most, because the owner can
   upgrade and settle.
2. **Arbiter = multisig or a bonded arbitration contract.** Either a Safe that
   rules, or a contract that requires a bond, a challenge window and an appeal
   before a ruling can be settled, so one key cannot decide a split alone.
3. **A dispute delay before payout.** A ruling that pays out only after a delay
   longer than the challenge window gives the other party a route to escalate.

(1) is done for this deployment: the owner is a 2-of-3 Safe. (2) is live: the
bonded arbiter with a challenge window and a ruling delay is running behind the
arbitration proxy (implementation `0x8d8e3488058F83c0B43AF3D543797d1C3De392Bf`,
upgraded by the Safe). The arbiter must hold a bond to rule, a ruling pays only
after the delay, either party can challenge inside the window by matching the
bond, and the Safe hears the appeal and can slash the arbiter.
**This deployment runs `rulingDelay` = 1 day, not the 3-day design default**, so
a record reading 86400 is the live value, not a mistake. The remaining gap is
that the arbiter is still one key rather than a multisig or a bonded contract
with its own challenge mechanics: a rogue arbiter now pays for a bad ruling, but
it can still be the only arbiter.
