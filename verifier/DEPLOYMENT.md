# Running the verifier in production

Two requirements, both about the same thing: the verifier has to survive its own
sandboxes. Everything here was measured on a real host, not inferred.

## 1. Run it under an init that reaps

Run the verifier under `tini`, `s6-svscan`, `systemd`, or any supervisor that
calls `wait()` on orphans. `docker run --init` is enough.

Why: every sandboxed run starts a bubblewrap process with `--unshare-pid`.
bubblewrap forks a child to become PID 1 inside the new PID namespace. When the
sandbox ends, that child is reparented to the container's PID 1. If PID 1 never
calls `wait()`, the child stays a zombie forever, and it holds its user namespace
with it.

Measured, one sandboxed run at a time:

| what | count |
| --- | --- |
| zombies added per sandboxed run | 1 (always `bwrap`, always PPID 1) |
| user namespaces added per sandboxed run | 1 |
| a single conformance parity pass (21 cases, 47 sandboxed steps) | +47 zombies, +47 namespaces |
| user namespace limit on the test host | 3846 |
| sandboxed runs to exhaust it | about 3800, which is one afternoon of testing |

The same command with `--unshare-pid` removed leaks nothing, which is how the
cause was isolated. **Do not remove `--unshare-pid` to fix this.** Without it a
build can see and signal every other process on the host, which is a worse
failure than a leak.

When the namespaces run out, bubblewrap fails with `No space left on device` and
the verifier does not crash: every case reports the sandbox as unavailable and
returns 45/inconclusive. That is the correct score for "nothing ran", but it is a
silent outage, and it looks like a working verifier that has stopped verifying.
Watch for it.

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
