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
