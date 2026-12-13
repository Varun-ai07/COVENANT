# Runbook: move COVENANT proxy ownership to a Safe 2-of-3 behind a 48h timelock

Finding S3. All ten Base Sepolia proxies answer `owner()` with the same EOA:

```
0xa2BCf507C3A9603c9206B80ef842dE4FAC86d93f
```

Every `_authorizeUpgrade` in the v5 contracts is `onlyOwner`, so whoever holds that key can replace `CovenantEscrow` with a contract that pays out the entire balance, or `CovenantIdentity` with one that mints reputation. There is no timelock, so there is no reaction window.

This runbook removes the single point of failure. **Nothing here was executed.** No transaction was sent, no key was used. Every step is yours to run, and the dry run below prints the calls without signing anything.

```bash
node scripts/security/dry-run-ownership-transfer.cjs
SAFE_ADDRESS=0xYourSafe node scripts/security/dry-run-ownership-transfer.cjs
```

---

## 0. Before you start

- Create a Safe 2-of-3 on Base Sepolia with three keys you control in separate places (not three keys on one laptop). Note the address.
- Have the current owner EOA available. It is the only key that can perform steps 2.
- Do the whole thing on a fork first: `anvil --fork-url https://sepolia.base.org`. A timelock with wrong roles freezes upgrades permanently.
- Decide now whether you accept the consequence in step 5 (pause becomes a 48h operation).

## 1. Deploy the timelock

From the owner EOA, deploy OpenZeppelin `TimelockController`:

| Parameter | Value |
|---|---|
| `minDelay` | `172800` (48 hours) |
| `proposers` | `[Safe address]` |
| `executors` | `[Safe address]` |
| `admin` | `0x0000000000000000000000000000000000000000` |

Admin must be the zero address. That makes the timelock administer itself, so there is no leftover admin key that can bypass the delay. If your deploy tool insists on an admin, pass the owner EOA and then have it call `renounceRole(ADMIN_ROLE, ownerEOA)` before step 2.

Record the timelock address as `TIMELOCK`.

## 2. Transfer ownership of all ten proxies

From the owner EOA, call `transferOwnership(TIMELOCK)` on each proxy. One transaction each, in any order:

```
0xFa1bFd34290bf12A2F09Ea24Cda05E71cc79c1fF  CovenantIdentity
0x130e2027eB57C427Bf63E2B06d35B10CB20C4b77  CovenantEscrow
0x61124E9aDAd3167ED1DB644a901a5838c8725251  CovenantSettlement
0x4e7abC16c7f8bB65501bb451073a969345611D1d  CovenantArbitration
0x945d1576B71fA332e16B5a5fBD6Ca661B4DD1b8D  CovenantAttestation
0x128A14cf46D3a34c963AcF85a6EdEf6aF7A25342  CovenantGovernance
0x9A34ea8a30eD68c18b4Eb51B80916B90a7118f3D  TrainingMarketplace
0xE6ce269829E6c33A9038e055De026A804C5c464A  GrantProgram
0x7855E3BDf7d5FdCa33fF911E8B4B034263214371  InsurancePool
0xAEB709652712307092FE10Ffa0a58a0850b82Ad8  RevisionManager
```

Calldata is `transferOwnership(address)`, selector `0xf2fde38b`, then the timelock address padded to 32 bytes. The dry run prints the exact hex for each.

Do **not** do this in a loop from a script that sends blindly: confirm `owner()` after each transfer, because a failed transfer leaves that proxy on the old key while the others move.

## 3. Verify

After each transfer, `owner()` on that proxy must equal `TIMELOCK`. When all ten match, the EOA no longer has upgrade rights. Keep the EOA funded only for gas during this window; after step 3 it holds no authority.

Check also: `timelock.getMinDelay()` returns `172800`, and `timelock.hasRole(PROPOSER_ROLE, safe)` and `hasRole(EXECUTOR_ROLE, safe)` are true.

## 4. How an upgrade works afterwards

1. The Safe proposes:
   `timelock.schedule(proxy, 0, upgradeToAndCall(newImpl, initData), 0x00…00, salt, 172800)`
2. Wait 48 hours. Anyone can see the pending operation on chain, and anyone can cancel it while it is pending.
3. The Safe executes:
   `timelock.execute(proxy, 0, upgradeToAndCall(newImpl, initData), 0x00…00, salt)`

Anyone can execute once the delay has passed. Nobody can execute early. That is the whole point: a stolen Safe key still cannot push an upgrade without 48 hours of visible notice.

## 5. Consequences you are accepting

- `pause()` and `unpause()` are `onlyOwner`, so emergency pause becomes a 48h operation. If you want an instant pause, that has to be contract upgrade #1: add a `PAUSER_ROLE` granted to the Safe and a `pause()` that accepts it. Do that upgrade through the timelock once, then you have both safety and a fast brake.
- `setAuthorizedSettlement`, `setAuthorizedArbitration`, `setPlatformFee`, `emergencyWithdraw` become 48h operations too. That is intended for the money-moving ones; if a fee change needs to be fast, give it its own role in the same upgrade.
- `CovenantEscrow.emergencyWithdraw` now also refuses to touch escrowed funds (see S8), so the owner role is far less dangerous than it was.

## 6. Ordering, if you only do part of this

If you cannot do all of it at once, do it in this order: (1) deploy the Safe, (2) deploy the timelock, (3) transfer `CovenantEscrow` and `CovenantIdentity` first, because those are the ones that hold money and reputation, (4) the other eight. A half-migrated protocol is still better than one key holding everything, but do not stop half way through the list and leave it for a month.

---

# Runbook: deploy V5.1 (fix/thesis) and wire the new authorities

The `fix/thesis` changes alter storage layout and ABI on `CovenantEscrow`, `CovenantIdentity` and
`CovenantArbitration`. They are **not** in-place upgradeable: `CovenantEscrow` gains four storage
slots and `DisputeStorage.splitBps` changes width. Deploy fresh proxies and migrate.

## 1. Deploy

```bash
cd contracts
npx hardhat compile
node scripts/sync-abis.cjs          # refresh every shipped ABI copy
node ../scripts/check-abis.mjs      # fails if any copy drifted from the artifact
npx hardhat run scripts/deploy-v5.cjs --network <target>
```

`deploy-v5.cjs` already sets `authorizedSettlement` and `authorizedArbitration` on the escrow. It does
not set the verifier or the reputation authority, because both are operator decisions.

## 2. Wire the three new authorities

```bash
escrow.setVerifier(<verifier address>)            # fail-closed: no release until this is set
identity.setReputationAuthority(<escrow address>) # reputation moves only from the escrow
escrow.setAuthorizedArbitration(<arbitration>)    # required for settleDisputedTask
```

Order matters for one case only: until `setVerifier` runs, every `completeTask` reverts with
`NoPassingVerdict`. That is the intended fail-closed default, but do not leave it unset on a live
deployment where workers are expecting payment.

## 3. Verify the wiring

```bash
escrow.verifier()                 # == the verifier key the auto-verifier runs with
escrow.verificationThreshold()    # 70 unless you deliberately moved it
identity.reputationAuthority()    # == escrow proxy
escrow.hasPassingVerdict(1)       # false for a fresh task, true after a passing verdict
```

If `identity.reputationAuthority()` is not the escrow, payouts still work but scores never move:
the escrow logs `ReputationUpdateSkipped` and swallows the failure by design.

## 4. Migrate open tasks

Tasks in `Submitted` need a verdict before they can be released. Either let the verifier service
attest them (`submitVerdict`), or settle them through the dispute path if the work is in question.
Tasks in `Disputed` on the old deployment cannot be migrated; settle them on the old escrow before
cutting over, using the old flow, and record the outcome.

## 5. What the verifier key is now

The verifier key can release money by signing a verdict. Treat it like a payment key:

- run it in the auto-verifier service only,
- never reuse the deployer key,
- rotate with `setVerifier` (through the timelock once ownership has moved) if it is exposed,
- a leaked verifier key cannot steal escrow (it still needs the client's approval signature) but it
  can approve junk work, so rotate immediately if you suspect exposure.
