# Contract gaps the verifier works around

These are rules the tooling enforces because the contracts do not. Each one is a
place where the guarantee depends on which software happens to be talking to the
chain, and a different client could ignore it.

## 1. A worker must be registered and staked to be paid

`CovenantEscrow.createTask` accepts any `worker` address. `submitWork` only
requires that the caller is `task.worker`, and `completeTask` pays whoever that
is. `CovenantIdentity.register` is a separate contract, and the escrow never asks
it anything.

Consequence: a client and a worker can complete a task with no stake at all. The
stake is what makes a worker accountable — it is slashed on failure — so paying an
unregistered worker is the sybil path the identity contract exists to prevent.

What the tooling does today: `assertWorkerRegistered` in
`mcp/src/lib/worker-registration.ts` is called by both signing paths, the
auto-verifier and the bot, and neither will score or sign for an unregistered
worker. That closes it for our software and for nobody else.

What moving it into the contract would take:

1. A registration check in `submitWork` (and in `createTask` when a worker is
   named), reading `CovenantIdentity.isRegistered(worker)` and reverting with a
   named error. The identity address has to be a storage variable on the escrow,
   set behind the same owner path as `verifier`, because it is currently not
   stored there at all.
2. A decision about tasks already in flight: a task submitted by an unregistered
   worker before the change would become unclaimable, so the check belongs at
   submission time with no retroactive effect, or it needs a migration for the
   open set (two tasks on the December deployment).
3. A storage-layout change, therefore an upgrade behind the Safe, therefore a
   versioned implementation and a migration test that reads a task created before
   the upgrade and completes it after.

Until that exists, the rule is ours: correct, shared by both paths, and written
down here so nobody mistakes it for something the chain enforces.

## 2. A verifier must not sign for a worker it also holds

`CovenantEscrow.submitVerdict` refuses a signer that is the task's worker or the
task's client (`CovenantEscrow.sol:661`, `revert VerifierIsParty`), and every
money path re-checks the recorded signer (`rejectByVerdict`:707,
`hasPassingVerdict`:741-742, `_requirePassingVerdict`:960). That closes one key
judging its own work. It compares addresses, so it cannot see one operator
holding two of them: verifier key V signs, worker address W submits, and nothing
on chain links V to W. W submits the work, V passes it, and the escrow sees two
unrelated addresses behaving exactly as designed.

Consequence: an operator that runs the verifier and also supplies a worker can
pass its own work and release its own escrow, which is the failure the verdict
gate exists to prevent. No contract change can catch it with the state the
escrow has today; it knows two addresses per task and no operator behind either.

What the tooling does today: `assertWorkerOutsideKeySet` in
`mcp/src/lib/verifier-key-set.ts` is called by both signing paths, the
auto-verifier and the bot, before either signs. The key set is the signing
address plus every address the operator declares in `VERIFIER_KEY_SET`. A worker
in that set is refused with a reason that says what it is, and nothing is signed.

This is a mitigation and not a fix, and it is weaker than the contract rule
above in three ways that should be stated rather than implied:

1. It depends on the verifier behaving. A dishonest verifier, or any other
   client of the escrow, simply does not run this code.
2. It covers only the addresses declared. The list is every address the operator
   holds, including a contract wallet it controls: a Safe that submits work is
   still an address the operator holds, and is exactly the case an operator will
   not think of as one of its own. An operator that leaves a worker address out of
   `VERIFIER_KEY_SET` is not caught, and nothing in the software can tell whether
   the declaration is complete.
3. It is worker-side only. A verifier that is also the task's client, under a
   second address, is not refused by this check. That variant pays the operator
   back its own escrow rather than more, but a failing verdict from a
   verifier-client can still force a refund against an honest worker, so it is
   worth its own decision rather than a silent extension of this one.

What an on-chain binding would take is a separate decision with two real
options, new escrow state or a controller link in `CovenantIdentity`; see the
decision note circulated with this change.
