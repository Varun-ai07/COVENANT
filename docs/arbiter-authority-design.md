# Arbiter authority: design

Status: design, not implemented. The owner half of the money authority is done
(the Safe at `0xfC321C45B9705F87e4079C9F40c6D0122A2E20CF`, 2-of-3, owns all 13
proxies). This document is the arbiter half.

## The problem

`CovenantArbitration.submitRuling` accepts a ruling from the single `arbiter`
address with any `splitBps` from 0 to 10000. `settleDispute` is permissionless
and immediate, and hands the split to `CovenantEscrow.settleDisputedTask`, which
pays it out. So one key decides who gets any disputed escrow, and the losing side
has no route once that ruling exists.

The escrow's own guard (`msg.sender` may not be the task's client or worker)
stops a party from settling its own task, but it does not stop an arbiter from
awarding everything to a party it controls.

## What changes, and what does not

No escrow ABI change. `settleDisputedTask(uint256,uint16)` keeps its signature,
its `clientBps` bound and its client/worker caller guard. Everything below lives
in `CovenantArbitration`.

The escrow owner path stays as it is. That is the Safe now, so the path that used
to be one key settling a dispute alone is a 2-of-3 decision, and it is the same
body that hears an appeal. One story for both.

## Design

### 1. The arbiter is bonded

- `postArbiterBond()` payable, arbiter only. `arbiterBond` is a running balance
  held by this contract, excluded from `emergencyWithdraw` the same way
  `totalStaked` is.
- `submitRuling` reverts unless `arbiterBond >= requiredBond(disputeId)`, where
  `requiredBond` is `max(MIN_ARBITER_BOND, taskAmount * ARBITER_BOND_BPS /
  10000)`. A ruling on a large escrow therefore costs the arbiter real money up
  front. `MIN_ARBITER_BOND` and `ARBITER_BOND_BPS` are constants; both are
  settable within bounds by the owner, so a bond sized for testnet can be raised
  for real money without an upgrade.
- `withdrawArbiterBond(amount)` may only take the balance above the bonds
  currently needed by disputes that are ruled but not yet settled.

### 2. A ruling starts a clock instead of paying out

- `submitRuling` records `ruling`, `splitBps`, `ruledAt = block.timestamp`.
- `settleDispute` reverts while `block.timestamp < ruledAt + rulingDelay`, and
  reverts while a challenge is open. Nothing else changes about it: it stays
  permissionless, and it still pays through escrow.
- `rulingDelay` default 3 days, bounded `MIN_RULING_DELAY = 1 days` to
  `MAX_RULING_DELAY = 30 days`.

### 3. Either party can challenge inside the window

- `challengeRuling(disputeId)` payable, client or worker only, open only while
  `now < ruledAt + rulingDelay` and no challenge is open. The challenge bond must
  be at least `arbiterBond`'s contribution to this dispute, so escalating costs
  the challenger as much as the ruling is risking.
- A challenge sets `challengeOpen`, `challenger`, `challengeBond` and stops
  `settleDispute` from running at all.
- The appeal court is the owner (the Safe). `resolveAppeal(disputeId, clientBps)`
  is `onlyOwner`, only while a challenge is open, and sets the final split.
  - If the final split differs from the ruling, the arbiter's bond for this
    dispute pays the challenger up to the challenge bond, and the remainder of
    the challenge bond returns to the challenger. The rogue ruling cost the
    arbiter money.
  - If it matches, the challenge bond pays the other party, and the ruling
    stands. A frivolous challenge costs the challenger money.
- After `resolveAppeal`, `settleDispute` pays the final split once
  `rulingDelay` has passed since the resolution, so the same delay protects the
  appealed decision.

### 4. A ruling nobody challenges still pays

After `rulingDelay` with no challenge, `settleDispute` pays the ruling. That is
the point: the delay is a window for the losing side, not a veto for a party that
does nothing.

### 5. Storage

Append, in this order, and shrink `__gap` by the same number of slots:

```
mapping(uint256 => uint256) arbiterBondByDispute; // bond committed per dispute
mapping(uint256 => uint256) ruledAt;              // uint256 for a clean slot
mapping(uint256 => address) challenger;
mapping(uint256 => uint256) challengeBond;
mapping(uint256 => bool) challengeOpen;
mapping(uint256 => uint16) finalClientBps;        // set only by resolveAppeal
mapping(uint256 => bool) appealResolved;
mapping(uint256 => uint256) appealResolvedAt;
uint256 public arbiterBond;                       // total held
uint256 public rulingDelay;
uint256 public minArbiterBond;
uint256 public arbiterBondBps;
```

The existing `DisputeStorage` struct is not touched. Adding fields to it would
change the layout of every stored dispute.

### 6. Invariants the tests must pin

1. No settlement before `rulingDelay`, with or without a challenge.
2. A challenge freezes settlement; only the owner can resolve it.
3. A reversed ruling moves bond money from the arbiter to the challenger.
4. An upheld ruling moves bond money from the challenger to the other party.
5. `arbiterBond` accounting always covers every ruled-but-unsettled dispute, and
   `emergencyWithdraw` can never reach bond money or stakes.
6. A ruling from an unbonded arbiter is refused.
7. The escrow's client/worker guard still refuses a party that calls
   `settleDisputedTask` directly.

## What the tool layer still needs

The contract change keeps `submitRuling(disputeId, ruling, splitBps, signature)`
and `settleDispute(disputeId)` at the same signatures, so the MCP tools, the CLI
and both SDKs keep working against the new code. Two gaps remain and neither is
in this branch's contract work:

- No tool exposes `postArbiterBond`, `challengeRuling` or `resolveAppeal`, so a
  client using the MCP surface cannot post the bond its arbiter needs and cannot
  challenge a rogue ruling. The property exists on chain and is unreachable from
  the tools.
- The user-facing text for `settleDispute` still says only that it reverts
  `NotRuled` until a ruling exists. It now also reverts `RulingDelayNotPassed`
  and `ChallengePending`, which a user will hit routinely for the first three
  days after a ruling.

Both belong to whoever owns `mcp/` and `cli/`.

## Live proof plan, with the balances read at block 74233377

Read from the chain, not from a message:

| account | address | balance (ETH) |
| --- | --- | --- |
| deployer | `0x4749061B29e437D28B56fC7292DeF3276E7C1aF1` | 0.000227696992126505 |
| arbiter | `0xf5eB6502F034c9424A7C1B72578F73C9d3aD82B3` | 0.001299630843857283 |
| Safe | `0xfC321C45B9705F87e4079C9F40c6D0122A2E20CF` | 0 |
| Safe signer 1 | `0x354898296a136b606ca40a18Ef2c795dAE019b6F` | 0.001298363486701753 |
| Safe signer 2 | `0x521132E5E62faA7aDA36fF7bd870138829D03B13` | 0 |
| verifier | `0x7BCE5BaA1953295D207b26f4D78Bec7dc9B931E0` | 0.000386408455673988 |

The earlier plan (arbiter posts a 0.0005 bond, then moves 0.0015 to the challenger) cannot
execute: the arbiter no longer holds 0.002 uncommitted. A challenger also cannot be the arbiter
itself, because `challengeRuling` accepts only the task's client or worker.

Corrected plan, which the balances do support:

- Arbiter posts the 0.0005 bond: `0.001299630843857283` becomes `0.000799630843857283` free.
- Client: Safe signer 1, `0.001298363486701753`. It creates a small task (escrow 0.0001 ETH) and
  later posts the 0.0005 challenge bond, leaving about 0.0007 for gas.
- Worker: the deployer, `0.000227696992126505`, which only pays gas for `submitWork`.
- Ruling: the arbiter rules the whole escrow to the worker. The client challenges inside the
  window, the Safe resolves the appeal the other way, and the arbiter's bond pays the client.
- Nothing is transferred between accounts to make this work; every role pays from its own
  balance.

Re-read every balance immediately before executing. If any of them has moved enough to break
this shape, stop rather than improvising.

## Test plan

Local (hardhat, as the regression suite, never as evidence):
- rogue ruling reversed after a challenge, with the bond moving;
- rogue ruling unchallenged, paying after the delay;
- challenge after the window reverts;
- challenge by a non-party reverts;
- `settleDispute` before the delay reverts, after it pays;
- bond accounting across two concurrent disputes;
- `emergencyWithdraw` cannot touch `arbiterBond`.

Live, on Base Sepolia, with explorer links:
- the upgrade executed by the Safe (2 of 3), because the deployer can no longer
  upgrade;
- a real dispute ruled, challenged and reversed on the live proxy;
- a real dispute ruled and paid after the delay.

The live half needs the Safe signer items allowed in the vault. Until at least
two of the three are allowed, the upgrade cannot be executed by anyone.
