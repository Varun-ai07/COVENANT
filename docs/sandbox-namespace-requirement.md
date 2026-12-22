# The sandbox needs a reaping init

Every sandboxed step leaves one unreaped `bwrap` process and one user namespace
behind. That is not a teardown bug and it cannot be fixed from inside the
verifier: it is a consequence of PID isolation, and the fix belongs in how the
verifier is deployed.

## Measured

On a Linux box running this engine, twenty sandboxed steps in a row:

| | before | after | delta |
| --- | --- | --- | --- |
| processes | 489 | 513 | +24 |
| zombies | 425 | 446 | +21 |
| `bwrap` zombies | 409 | 430 | +21 |
| distinct user namespaces | 408 | 429 | +21 |

One zombie and one user namespace per run. The controlled comparison is the same
command with and without `--unshare-pid`: with it, one zombie and one namespace
per run; without it, none.

## Why

`bwrap --unshare-pid` forks a child that becomes PID 1 inside the new PID
namespace. When the sandboxed command exits, that child has no parent left inside
the namespace and is reparented to the host's PID 1. If the host's PID 1 is not a
reaping init, it never calls `wait` on it, so the process stays a zombie and its
user namespace stays alive with it. Nothing the verifier does can reap it: once it
is not our child, only PID 1 can wait for it.

Killing the process group on teardown does not help. The process is already dead;
what is missing is the wait.

## What it costs

Each run consumes a user namespace. The kernel default is a few thousand, and a
box that has been verifying for hours reaches it: `unshare -U true` then fails
with "No space left on device", the verifier's sandbox probe reports the sandbox
unavailable, and every case falls over on the sandbox gate. A verifier in that
state reports a refusal that looks like the deliverable's fault and is not.

## How it is proved

`verifier/proofs/reaping-flat.mjs` counts the zombies and pid namespaces this
harness could have left behind, and CI runs it inside a pid namespace whose PID 1
never waits (`verifier/proofs/leaky-namespace.mjs`, built on `leaky-init.c`). The
bare run asserts that the environment leaks - one zombie and one namespace per
step - and the run under `covenant-init` asserts that it does not. On a host
whose own PID 1 reaps, the bare run comes out flat and fails on purpose: a green
there would say nothing about the wrapper.

## What to do

1. Run the verifier under a reaping init: `tini -g --`, `s6-svscan`, or systemd's
   default. This is the only fix that covers processes `bwrap` spawns below us,
   and it is one line in the deployment.
2. Or set `PR_SET_CHILD_SUBREAPER` in the verifier at startup, so orphans
   reparent to the verifier and its run loop can reap them. That needs a native
   call and is the better fix if the verifier is ever run as PID 1.
3. Do not remove `--unshare-pid`. PID isolation is worth more than the leak: a
   deliverable that can see and signal host processes is a worse problem than a
   zombie per run.
4. Watch it: if the process count climbs while the engine runs, the deployment is
   missing the init, and the sandbox probe will start refusing before anything
   else fails.
