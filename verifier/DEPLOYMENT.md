# Deploying the verifier

The engine scores a repository by running its build and its tests inside a
sandbox: `bwrap` with the network unshared, the pid namespace unshared, and the
tree bound read-only where it can be. That isolation is worth its cost, and one
part of the cost has to be paid by whoever deploys the server.

## The leak: one zombie and one namespace per sandboxed step

`--unshare-pid` makes bwrap fork a child that becomes PID 1 in the new pid
namespace. When the sandbox ends, that child is reparented to the container's
PID 1. A container's PID 1 is usually the application itself, which never calls
`wait()`, so the child stays a zombie and its user namespace lives on.

Measured on the async engine, on a box running the MCP server directly:

| sandboxed steps | processes | zombies | pid namespaces |
| --- | --- | --- | --- |
| before, 100-step run | 111 | 41 | 104 |
| after, 100-step run | 212 | 142 | 205 |

That is 1.01 processes, 1.01 zombies and 1.01 namespaces per sandboxed step. A
verifier that scores a few hundred repositories in a day will exhaust a
container's process table and its namespace limit.

The zombies already on a box when you start belong to its PID 1 and nothing will
ever reap them. That is the whole argument for running the server under an init:
whatever is above it has to be something that waits.

## What to do about it, in order of preference

1. **Use the platform's init.** It is one flag or one line and it needs nothing
   from us:
   - Docker: `docker run --init ...`
   - Kubernetes: `shareProcessNamespace` with an init that reaps, or a
     `tini`/`s6` entrypoint
   - systemd: `KillMode=mixed` and the service as a normal unit, which reaps
     through systemd itself
   - Compose: `init: true`

2. **Run the server under `covenant-init`** when the host has no init available.
   It is a small C wrapper in `mcp/tools/covenant-init.c`: it sets
   `PR_SET_CHILD_SUBREAPER`, forks the server, and waits for every child rather
   than only the one it started, so anything the server leaves behind reparents
   to it and is reaped there. Exit status and signals pass through, and bwrap
   still unshares the pid namespace; isolation is unchanged.

   ```
   npm run build:init --workspace @varun-ai07/covenant-mcp
   mcp/tools/covenant-init node mcp/dist/index.js --stdio
   ```

   The build is best effort by design. Without a C compiler it prints that no
   compiler was found, says to use an init from elsewhere, and exits 0. A
   verifier that cannot install on a machine without gcc would be worse than one
   that leaks a namespace slowly, so no build or install step depends on it.

## Proof

`verifier/proofs/reaping-flat.mjs` counts processes, zombies and pid namespaces
around a run of real sandboxed steps, and counts only the ones this harness could
have created. Kernel threads and host churn are excluded; descendants of the
harness are attributed, and so is anything that started inside the window and was
reparented to PID 1 or to a subreaper above the harness. Every run prints the
table it judged - seen, kernel threads excluded, unattributable excluded,
attributable - and names every process that appeared with the reason it was
counted or excluded, so a red run says what moved it:

```
node verifier/proofs/reaping-flat.mjs --steps 100                     # the leak
mcp/tools/covenant-init node verifier/proofs/reaping-flat.mjs \
  --steps 100 --assert-flat                                           # flat
```

The earlier raw-count measurement on this box was 213 processes, 142 zombies and
205 namespaces before 300 steps under `covenant-init`, and the same three numbers
after. The 142 zombies are the ones already there from earlier unwrapped runs:
they started before any window, so they are unattributable now and neither fail a
run nor hide a leak in it.

The rules live in `verifier/proofs/lib/process-attribution.mjs` and are tested on
their own (`node --test verifier/proofs/lib/process-attribution.test.mjs`), which
CI runs before the proof, so a change that would stop the proof catching a leak
fails in seconds instead of passing a green proof.

### Where the proof means something

A flat run only says something about the wrapper where a leak is visible. On a
host whose own PID 1 reaps - systemd on the CI runner - nothing is left behind
whether `covenant-init` reaps or not, so a wrapper that does nothing at all also
comes out flat. The proof therefore runs inside a pid namespace whose PID 1 never
waits (`verifier/proofs/leaky-namespace.mjs`, built on `leaky-init.c`), and CI
runs it twice: bare, asserting that the environment does leak, and under
`covenant-init`, asserting that it leaves nothing behind.

```
node verifier/proofs/build-leaky-init.mjs
node verifier/proofs/leaky-namespace.mjs \
  node verifier/proofs/reaping-flat.mjs --steps 100 --assert-leaks
node verifier/proofs/leaky-namespace.mjs \
  mcp/tools/covenant-init node verifier/proofs/reaping-flat.mjs --steps 100 --assert-flat
```

The first of those is what keeps the proof from turning back into a ritual: if
the environment ever starts reaping on its own, the bare run fails with "nothing
leaked in an environment built to leak" instead of passing a green that means
nothing. `leaky-init` is a test fixture and is not for deployment.

The namespace is made by the first of three mechanisms that passes a probe, and
the order is not arbitrary. On the CI runner bubblewrap cannot nest: inside a
bwrap-made pid namespace the sandbox's own probe reports bubblewrap unavailable,
so the steps run unnamespaced and nothing can leak. That is why the wrapper tries
`unshare --pid` as root first (root in the initial user namespace can still make
the namespace the runner's bwrap cannot), then `unshare --pid`, then
`bwrap --unshare-pid --as-pid-1`, and accepts one only after running the
sandbox's own probe inside it. A mechanism that cannot run a sandbox inside itself
is not an environment where a leak is visible, and the run fails with all three
rejections rather than reporting a green.

CI runs all of this on every push when a C compiler is present, and says so
loudly when it is not, so the wrapper cannot rot silently.

Measured on CI (ubuntu-latest, 100 steps): bare inside the leaky namespace, 3
attributable processes before and 103 after, 100 new pid namespaces, and the step
passes because that is what it is there to see. Under `covenant-init`, 3 before
and 3 after, no new namespace, flat. Under a wrapper that waits only for its own
child and sets no subreaper, 4 before and 104 after, 100 new namespaces, and the
job fails on them. The red run is the point: it is the only thing that makes the
green one evidence about `covenant-init` rather than about the host.

Two limits are deliberate, and neither is fixed by running in a leaky namespace:

- A process the harness's own init starts during the window looks exactly like an
  escaped child that reparented to it. Both are attributed, and the printed line
  names the command, so a reader sees `systemd-resolve` where they expected a
  sandbox child. Trusting init instead would lose the escape detection with it.
- Where bubblewrap is unavailable the steps run unnamespaced. The proof prints
  that and marks its success line `(unnamespaced)`, and it refuses
  `--assert-leaks`: such a run can show that host churn does not fail it, not
  that a namespace was reaped.

See also `docs/sandbox-namespace-requirement.md` for the measurement that first
found the leak.

## 2. The binary is its own subreaper

`covenant-verifier` calls `prctl(PR_SET_CHILD_SUBREAPER, 1)` at startup, so
anything a sandbox leaves behind reparents to the verifier instead of to PID 1,
and the verifier reaps it after every run. That covers the orphan even on a host
whose init does not wait.

The TypeScript engine cannot do this from JavaScript, so for the engine the
reaping init in requirement 1 is not optional.

## Checking a host

```
ps -eo stat,comm | awk '$1 ~ /^Z/' | wc -l        # must stay flat
lsns -t user -o PID | wc -l                        # must stay flat
unshare -U true                                    # must exit 0
```

Run a parity pass and compare. If the zombie count grows by one per sandboxed
run, the host is not reaping and the verifier will exhaust it.

## Cost of the alternative

Wiping caches or restarting the process hides the symptom and not the cause: the
namespaces are held by unreaped zombies, which no verifier code can reap once
they are no longer its children. A fresh container postpones this by one
afternoon of testing.
