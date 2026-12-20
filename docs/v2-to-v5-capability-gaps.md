# V2 to V5: capabilities that existed and are now missing

Status: audit, 2026-12-20. Written against main `bc3c4a9`.

This is not a rename list. Renames are cheap and the clients already follow
them. This is the other question: what could V2 do that V5 cannot, what did V2
enforce that V5 does not, and what did V2 emit that V5 now leaves to be
reconstructed by whoever is watching.

## How this was produced

Not from memory. The function and event surfaces were diffed mechanically from
the committed artifacts:

- V2 side: `contracts/artifacts/contracts/<Contract>.sol/<Contract>.json`, the
  compiled output of the contracts in `contracts/contracts/`, which is the V1
  and V2 generation the deployment records call `V2` (`contracts/v2/deployed-addresses.json`).
- V5 side: `contracts/artifacts/contracts/v5/{core,extensions}/...`, the
  December deployment's contracts.
- Every pair was compared on `name(types)` signatures, so an argument change
  counts as a different function. Each missing entry was then read in the V2
  source to see what it did, and searched for in the V5 source to see whether it
  moved, was replaced, or simply is not there.
- The tool layer was read for what it does about each gap: `mcp/src/tools`,
  `cli/src/commands`, both SDKs, and `README.md`.
- Test coverage was checked on both sides: `contracts/test` has no V2 suite at
  all, so nothing that was removed is covered by a test on either side.

Verdicts used below:

- **Deliberate**: V5 does something else on purpose, and the difference is
  defensible.
- **Hole**: the capability is gone and nothing replaced it.
- **Undecided**: the difference may be deliberate but nothing in the repo says
  so, so it is a decision nobody has made yet.

## The short version

| # | Capability | V2 | V5 today | Verdict |
|---|---|---|---|---|
| 1 | Slash an agent's identity stake | `slashStake(address,uint256)`, `StakeSlashed` | nothing takes an agent's stake | **Hole** |
| 2 | List agents, or find them by capability | `getAllAgents`, `registeredAgents`, `getAgentCount`, `getAgentsByCapability`, `capabilityToAgents` | `totalAgents` and `getAgent(address)` only | **Hole** |
| 3 | List a client's or worker's tasks | `getClientTasks`, `getWorkerTasks` | `getTask(id)` and `taskCount` only | **Hole** |
| 4 | Milestone payments | `createTaskWithMilestones`, `submitMilestone`, `verifyMilestone`, `getMilestone(s)` | nothing | **Hole** |
| 5 | Collective deliverable submission | `submitDeliverable`, `claimDeliverable`, encrypted map | a collective task can be launched, no one can deliver into it | **Hole** |
| 6 | Protocol fee on ETH tasks | `PROTOCOL_FEE_BPS`, `feeRecipient`, `accumulatedFees`, `withdrawFees` | no fee on ETH escrow, 1% `PROTOCOL_FEE_BPS` on ERC20 escrow | **Undecided** |
| 7 | On-chain Q&A between client and worker | `submitQuery`, `respondToQuery`, `taskQueries` | nothing | **Hole** |
| 8 | Proof-based capability verification | Groth16 verifiers, `verifyCapabilityProof`, `useNullifier` | issuer-trusted `grantCapability` only | **Deliberate**, with a caveat |
| 9 | Bidding marketplace | `OpenTaskMarket`: bids, counter offers, worker selection | direct assignment only | **Deliberate**, documented |
| 10 | Jury and randomness in disputes | `castVote`, Chainlink VRF jury selection | one bonded arbiter, owner appeal | **Deliberate** |

Items 1 to 5 are the ones that change what the product can promise. The rest are
differences worth writing down, not emergencies.

## Identity: AgentRegistry to CovenantIdentity

**1. The stake cannot be taken. Hole.**

V2 had `slashStake(address,uint256)` and emitted `StakeSlashed(address,uint256)`.
V5 has `increaseStake`, `withdrawStake` and nothing else that touches the stake.
`withdrawStake` is the agent taking its own money; no path takes it away.

The only forfeiture left anywhere is in `CovenantArbitration`, where
`STAKE_SLASH_BPS = 5000` moves half of the losing side's *dispute* stake to the
winner at settlement. That is a different pot: it is staked per dispute, not the
registration stake, and it emits no event of its own, so a monitor has to
reconstruct it by comparing each staker's `DisputeStaked` amount with that
staker's `DisputeSettled` payout.

Why it matters: the registration stake is the sybil resistance. A deposit that
can never be forfeited is a deposit, and every "staked agent" claim in the docs
rests on it being at risk.

To restore: a slashing path on `CovenantIdentity` (owner, or an authorized
arbitration contract) that reduces `stake`, credits the recipient, and emits
`StakeSlashed(address indexed agent, uint256 amount, address indexed to,
bytes32 reason)`. It has to exclude slashed stake from `totalStaked` the same
way `withdrawStake` does, and it needs the storage-layout check the other
upgrades use. This is a contract change plus an upgrade, not a tool change.

**2. No way to list agents, or find them by capability. Hole.**

V2 exposed `getAllAgents()`, `registeredAgents(uint256)` (indexed), `getAgentCount()`,
`getAgentsByCapability(string)` and `capabilityToAgents(string,uint256)`.
V5 exposes `totalAgents()` and `getAgent(address)`. There is no enumeration and
no capability index.

Consequence, visible in the tools: `corven_find_workers` cannot ask the chain
who exists, so the MCP keeps a local store of agents it has seen. That store is
per-machine, so a fresh client sees an empty market, and two clients disagree
about who is available. The chain is the only shared truth and it does not
answer the question.

To restore: a paginated `agentsAt(uint256)` plus `agentsByCapability(string,uint256)`
backed by an append-only array and a capability index, or an off-chain indexer
declared as the supported path. The first is a contract change; the second is
an honest documentation change plus a hosted index. Right now the repo does
neither and the local store pretends.

**3. Proof-based capability verification is gone. Deliberate, with a caveat.**

V2 had Groth16 verifiers (`Groth16VerifierCapability`, `Groth16VerifierReputation`),
`CapabilityVerifier`, `verifyCapabilityProof(address,string,bytes)`,
`useNullifier(bytes32)` and `usedNullifiers`. V5 replaces all of it with
`grantCapability` and `revokeCapability` from a trusted issuer.

The caveat: a capability is now only as good as the issuer's key. There is no
way for an agent to prove a capability without one, and no nullifier, so a
proof cannot be made single-use. If the issuer is the product, fine. If agents
are supposed to be self-sovereign, this is the load-bearing loss.

**4. Authorized contract list became one authority. Deliberate.**

`addAuthorizedContract`/`removeAuthorizedContract`/`authorizedContracts` became a
single `reputationAuthority` address. Narrower, simpler, and the escrow is that
authority. No action needed unless more than one writer is ever required.

**5. Reputation writes are safer. Improvement.**

`updateReputation(address,int256)` was callable by authorized contracts with no
bound. `applyReputationDelta(address,int16,bytes32)` is authority-only, bounded
by `MAX_REPUTATION_DELTA`, clamped to `[0, MAX_REPUTATION]`, and carries the
reason that caused it. Worth stating because it shows the generation was not
only subtraction.

## Escrow: TaskEscrow to CovenantEscrow

**4. Milestones are gone. Hole.**

V2: `createTaskWithMilestones`, `submitMilestone`, `verifyMilestone`,
`getMilestone`, `getMilestoneCount`, with `MilestoneCompleted` and
`MilestonePaid` events. V5: none of it. A task is one deliverable, one verdict,
one payout.

The tools still carry the shape: `corven_task` lists `submit_milestone` and
`verify_milestone` as actions and its own description says they have "no V5
escrow equivalent; reverts on CovenantEscrow", and `covenant milestones`
commands still target the V1 escrow. So the product advertises milestone work
and cannot do it. That is worse than not having it: a client reading the tool
list believes staged payments are available.

To restore: milestone storage and three functions on the escrow
(`createTaskWithMilestones`, `submitMilestone`, `verifyMilestone`) that release
a share per milestone instead of the whole amount, with the verdict gate still
in front of each release. Otherwise remove the actions and the CLI commands and
say staged payment is not supported. Leaving them as actions that revert is the
one option that should not survive.

**5. Subtasks became batches. Partial.**

`createSubtask`, `childTasks`, `getChildTasks` and `SubtaskCreated` are gone from
the escrow. `ParallelTaskBatch` keeps the idea at the batch level
(`createBatch`, `aggregateResults`, `getBatch`), and `corven_batch` already
answers that per-subtask submission is not available. So a batch exists but the
escrow does not track a parent-child tree, and each subtask's money is not
escrowed separately. Undecided rather than hole, but the docs should say that a
batch is a fan-out, not a hierarchy.

**7. The client-worker Q&A channel is gone. Hole.**

V2: `submitQuery(uint256,string,uint8)`, `respondToQuery(uint256,string)`,
`taskQueries`, `getQuery`, `getQueryCount`, `isLatestQueryResponded`, with
`QuerySubmitted` and `QueryResponded`. V5: nothing.

Consequence: a worker with a question about a task has no on-chain channel, and
nothing the verifier or an arbiter can read later about what was asked. The
practical substitute is an off-chain chat that leaves no evidence, which is
exactly what a dispute needs.

To restore: small. Two functions and a per-task array of (asker, text hash,
answered) plus the two events. Cheap relative to what a dispute costs without it.

**6. The protocol fee exists for ERC20 and not for ETH. Undecided.**

`MultiTokenEscrow` has `PROTOCOL_FEE_BPS`, `feeRecipient` and `tokenFees`.
`CovenantEscrow` has no fee at all: V2's `PROTOCOL_FEE_BPS`, `feeRecipient`,
`accumulatedFees` and `withdrawFees` were not carried over. So the same product
charges a fee on token-denominated work and none on ETH work. Either the fee is
a product decision and it belongs on both, or it is not and it should come off
the ERC20 side. Right now it depends on which token the client happens to use.

**8. Priority pricing is gone. Deliberate.**

`PRIORITY_FEE_BPS_LOW/MEDIUM/HIGH/URGENT`, `createAndFundTaskWithPriority`,
`getTaskPriority`. V5 has no notion of urgency. Fine if the deadline is the only
signal, but it is a pricing lever the product used to have.

**9. The client cannot release alone any more. Deliberate, and stronger.**

V2 `verifyTask(uint256,bool)` and `verifyBatch(uint256[],bool[])` let the client
release. V5 gates every release on a verifier-signed verdict
(`NoPassingVerdict`), and the client's `completeTask` needs one too. This is the
verdict gate, it is tested (`thesis-verdict-gate.test.cjs`), and it is an
improvement: it removes "the client just decides". Worth naming because it is
the largest behavioural change between the generations, and a client migrating
from V2 will be surprised.

**3. No per-party task enumeration. Hole.**

V2: `getClientTasks(address)`, `getWorkerTasks(address)`, `tasks(uint256)` as a
public struct getter. V5: `getTask(uint256)` and `taskCount()`. A client cannot
ask the escrow "which tasks are mine" and a worker cannot ask "which are
assigned to me". The MCP answers `list` from a local store for the same reason
as the agent list, and the store is per-machine.

To restore: two mappings from address to task ids, or an indexer. The mapping
costs storage per task but is simple; the indexer is the scalable answer and
should then be documented as required.

## Attestation: ReceiptVerifier to CovenantAttestation

Covered, with renames only. `createReceipt` became `attest`, `invalidateReceipt`
became `revoke`, `getReceiptsByAgent` became `getAgentAttestations`,
`receiptCount` became `attestationCount`, `batchVerifyReceipts` became
`attestBatch`, `addAuthorizedIssuer`/`removeAuthorizedIssuer` became
`registerIssuer`/`revokeIssuer`. One thing did not move: V2 receipts carried a
type enum, and V5 attestations carry a schema id registered through
`registerSchema`. That is a fair replacement. No hole here.

## Arbitration: DisputeArbitration to CovenantArbitration

**10. Jury and randomness are gone. Deliberate, and it changes the trust model.**

V2 selected a jury with Chainlink VRF (`VRFRequestSent`, `VRFRequestFulfilled`,
`JurySelected`) and decided by `castVote` (`VoteCast`). V5 has one `arbiter`
address, a signature-checked `submitRuling`, and the owner as the appeal court.
That is a deliberate trade: fewer moving parts and no oracle dependency, in
exchange for trusting one key. The bonded-arbiter work on `fix/contracts-money`
is what makes the single key cost something.

Two consequences to state plainly. There is no randomness source in V5 at all,
so any future juror design starts from zero. And a ruling still cannot be
challenged on chain without the bond work, which is why that work matters.

**A slash emits nothing. Hole, in the observability sense.**

Covered above: the forfeit exists, is 50% of the losing side's dispute stake,
and is only derivable by diffing two other events. A `StakeSlashed(disputeId,
loser, amount, winner)` emitted where `_stakePayouts` computes it would make it
a fact rather than an inference.

## Insurance: AgentInsurance to InsurancePool

Renames, and the governance survived. `payPremium` became a contribution on
`joinPool`, `claimInsurance` became `fileClaim`, `getClaim` became `claims`,
`claimCounter` became `claimCount`, `getMemberInfo` became `members`,
`startGovernanceVote` became `voteOnClaim` with `approveClaim`/`payClaim`. The
one thing lost is a premium priced per task: V2 took a premium against a
specific `taskId`, V5 takes a contribution into a pool. That is simpler and
arguably fairer, but it means insurance is no longer tied to the task a client
is about to fund, so a client cannot insure one job. Undecided.

## Market: OpenTaskMarket has no V5 successor

**9. Bidding is gone. Deliberate, documented.**

`postOpenTask`, `submitBid`, `withdrawBid`, `selectWorker`, the counter-offer
pair, `getBid`, `bids`, `getAllTasks`. V5 assigns a worker at creation and
escrows the payment in the same call. `README.md` says so and the tools answer
that V5 uses direct assignment, which is the right way to handle a deliberate
removal. Recorded here so the list is complete: a market with price discovery
is not part of V5.

## Batch and Collective

`ParallelTaskBatch`: `getBatchStatus`, `getBatchDetails`, `areAllSubtasksSubmitted`,
`getAggregatedResult`, `batches` became `getBatch`, `aggregateResults`,
`batchCounter`. Renames, and `BatchCreated` became `BatchSettled`. No hole.

**5. AgentCollective lost deliverable submission. Hole.**

V2: `submitDeliverable(uint256,uint256,bytes32[])`, `claimDeliverable(uint256)`,
`encryptedDeliverableMap`, `decryptedFlags`, `contributions`, plus
`DeliverableEncrypted` and `DeliverableClaimed`, with `LitProtocolIntegration`
for the encryption. V5 keeps `createCollective`, `joinCollective`,
`launchCollectiveTask` and `getCollective`: a collective can be formed and a
task launched, and then nothing. No member can submit a deliverable, no one can
claim one, and the encryption integration is not deployed at all.

So a collective task can only ever be completed by the client's own off-chain
process. To restore: `submitDeliverable` and `claimDeliverable` on the V5
collective, with the deliverable hash written per member, and a decision on
whether encryption is in scope. This is the second most load-bearing hole after
the stake, because it is a feature the product describes and cannot do.

## Wallet, ZK and Lit

`AgentWallet` and `LitProtocolIntegration` have no V5 successor. `AgentWallet`
was a per-agent wallet contract; V5 assumes the agent's own address. `Lit` was
the encryption path for collective deliverables. Both are deliberate removals
except that the collective still expects encrypted deliverables in its V2 shape,
which is item 5.

## What the tool layer does about all of this

- `corven_task` keeps `submit_milestone` and `verify_milestone` as actions that
  it documents as reverting. That is an advertisement for a feature that does
  not exist. Remove them or implement them.
- `corven_find_workers` and `corven_task list` answer from a local store because
  the chain cannot enumerate. This should be said in the tool description: a
  user on a fresh machine sees an empty market and has no way to know why.
- `corven_router` quickstart now refuses with a sentence. `corven_market` bid
  and select answer that V5 uses direct assignment. Those are the model for how
  a removed capability should look from a tool.

## Test coverage

`contracts/test` contains no V2 suite. Every test in the repo is written against
V5 (`thesis-*.test.cjs`, `v5-*.test.cjs`, `adversarial-*.test.cjs`,
`security-*.test.cjs`). So none of the capabilities removed between the
generations is covered by a test on either side, and nothing would have failed
if one of them was removed by accident rather than on purpose. The distinction
between "we decided not to" and "we forgot" is currently not recorded anywhere
except this document.

## What to fix before calling this fit for real money

1. **Slashable identity stake.** The registration model rests on it. Contract
   change, upgrade, tests.
2. **Agent and task enumeration.** Without it the market only exists on the
   machine that has seen it. Either index on chain or run and document an
   indexer.
3. **Collective deliverable submission.** A feature that cannot complete.
4. **Milestones, one way or the other.** Implement, or delete the actions and
   the CLI commands that pretend.
5. **The protocol fee decision.** Same fee on both escrows, or none.
6. **A Q&A channel.** Cheap, and the absence costs a dispute its evidence.

Items 7 and 8 in the short table (proof-based capabilities, priority pricing)
are losses to write down and accept, not to restore in a hurry.
