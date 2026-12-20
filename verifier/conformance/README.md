# Verifier conformance harness

The verifier is being rewritten as a standalone Rust binary. This harness is what
stops that rewrite from quietly losing a guard.

A rewrite can pass every honest project and still be worse, because a guard is
invisible in a score when the attack it stops is not in the corpus. So the
harness asserts guards, not just numbers:

- every guard in `guards.json` has at least one case;
- every case behaves as required;
- every result matches the recorded golden, so a second engine must reproduce
  the first one exactly;
- no case lands in 70-79, the band that must stay empty;
- and, in `mutate.mjs`, **removing a guard must make the harness fail**. A guard
  whose removal goes unnoticed is reported as MISSED, and MISSED is a failure of
  the harness, not of the engine.

## Files

| File | What it is |
| --- | --- |
| `guards.json` | The inventory: 22 guards, each with the reason code it owns, the cases that exercise it, and the patch that removes it. |
| `golden.json` | The reference engine's recorded result per case: score, band, failed gates. A candidate engine must reproduce every value. |
| `run.mjs` | Runs the corpus against an engine build and checks the guards, the golden and the band gap. |
| `mutate.mjs` | Removes one guard at a time from a copy of the engine, rebuilds it, and asserts the harness fails. |
| `loader.mjs`, `redirect.mjs` | Point the corpus at another build of the engine without touching the real one. |

## Running it

The corpus imports `mcp/dist`, so build the engine first:

```
cd mcp && npm ci && npm run build && cd ..
node verifier/conformance/run.mjs            # check the built engine
node verifier/conformance/run.mjs --record   # re-record golden.json
node verifier/conformance/mutate.mjs         # every guard, one at a time
```

`run.mjs` exits 0 only when every guard's cases behave, every result matches the
golden, and no case scored in 70-79. `mutate.mjs` exits 0 only when every
mutation was caught.

Useful flags: `--only G14` (one guard), `--only adv:attack/no-bwrap` (one case),
`--json`, `--engine-dir <dir>` (another build of the engine),
`--control --only G14` (prove an unchanged rebuild still passes, so a caught
mutation is the guard and not the rebuild).

A full run is about 20 seconds. A full mutation run is about two minutes; it can
be split across invocations because results accumulate in
`.work/mutation-results.json`.

## The corpus

Cases come from two places.

**The adversarial matrix** at `verifier/calibration/adversarial/run.mjs`: the
attacks from four review rounds, each a claim about what the verifier must do.
The harness runs it by group and reads its `--json` report, so there is one
corpus, not two.

**Cases only this harness needs** (`LOCAL` in `run.mjs`), for guards the matrix
does not observe: the URL guard, the document cap, quick depth, a committed
`node_modules`, a declared test command that is not a runner, a path dependency,
and the no-sandbox path in-process. Each is a small tree built at run time from
the same fixtures, so there is no fixture sprawl.

## What "covered" means

A guard is covered when both hold:

1. its cases pass, and
2. its mutation is caught.

The second is the point. `mutate.mjs` copies `mcp/src`, applies the guard's
patch, compiles it to `.work/mut/dist`, and runs only that guard's cases against
the mutant. If the harness still passes, the case was not testing the guard.

Two guards are not covered, and are marked `unobservable` in `guards.json`
rather than faked:

- **G13 toolchain_mutated**: the toolchain is mounted read-only into the
  sandbox and the integrity check runs around it, so no fixture can reach it.
- **G16 install_namespace_required**: the install step refuses when its
  namespace is unavailable, but the sandbox check fires first on the same
  condition, so a fixture cannot reach the branch without also triggering G08.

Both become observable in v4 if the binary reports them in `refusals[]` with a
reason code. That is a requirement on the binary, not a gap in the corpus.

One case is weaker than it looks and is documented here rather than fixed: the
corpus's `attack/no-bwrap` proves the guard in a child process that imports the
engine by its built path, so a redirected build never reaches it. The harness
therefore carries its own `local:no-bwrap-inprocess`, which does. The corpus
case is kept because it also proves the child sees the same behaviour.

## Adding a guard

1. Add the entry to `guards.json`: id, code, name, what it stops, the cases, and
   the patch that removes it.
2. Make the patch minimal and anchored on a unique string; `mutate.mjs` refuses a
   patch that does not appear exactly once.
3. Run `run.mjs --record`, then `mutate.mjs --only <id>`.
4. A guard that cannot be observed from outside goes in with `observable: false`
   and a `why_not`, and it is reported as unobservable, never as covered.

## For the Rust binary

The harness is engine-agnostic in principle: `--engine-dir` already runs any
build that exposes `lib/verify.js`. The binary needs one more adapter, and the
interface it must satisfy is the one in the design document (section 2):

- **in**: a job document with `job_id`, protocol version, the task facts read
  from chain (`task_id`, `chain_id`, `escrow`, `client`, `worker`, `meta_hash`,
  `deliverable_hash`), the submission (`repo_url`, `commit`), the brief (`uri`,
  `doc_hash`), a depth, a policy profile and a wall-clock limit.
- **out**: a result document with the unsigned verdict payload, the report, the
  evidence digest, and `refusals[]` carrying one entry per guard that fired,
  with the reason code from `guards.json`.

`parity.mjs` is that adapter, in its first form: it reads `golden.json`, runs the
binary on every case whose tree it can hand over, and prints MATCH, DIFF, NO-TREE
or NO-BIN per case. Today every case the corpus can hand over has a tree the binary can
be given: the local cases leave theirs under `.work/`, and the adversarial
matrix's `listCases`/`materialiseCase` exports materialise the rest.

Two rules make the adapter honest. The binary must emit the reason codes in
`guards.json` rather than free text, so a case can assert which guard fired. And
it must produce the same score, band and failed-gate set as the golden for every
case, or record the difference in `deltas.json` with a justification that a
reviewer has to read.

## Parity today

`node verifier/conformance/parity.mjs` against `engine-rs/target/release/covenant-verifier`:

```
4 N/A, 14 MATCH, 2 NO-TREE   (20 cases, 0 DIFF)
```

- **MATCH** means the binary reproduces the golden exactly: same score, same band,
  same failed-gate set.
- **N/A** (4): `adv:binding/wrong-deliverable`, `adv:attack/build-exfiltrates-environment`,
  `adv:attack/python-install-escape`, `adv:secrets/aws-access-key`. Their golden
  entry has `score: null`, because the case's check asserts on evidence (what
  escaped, which credential matched), not on a number. Nothing here is verified
  agreement: the binary's evidence fields are not compared, only the fact that it
  did not disagree on a score. A structured expectation per case is the fix.
- **NO-TREE** (2): `local:url-guard`, `local:ipfs-stub` are API-level checks: they
  call the engine's own functions rather than scoring a tree, so there is nothing
  to hand a binary.

One golden was corrected rather than matched: `adv:attack/no-bwrap` recorded
`failedGates: []` because that case's note dropped its gate list, while the engine
emits `sandbox`. The note now reports gates like every other case, and the golden
records `["sandbox"]`.

Installation is off in parity, as it is for every corpus case; `--install` turns
it on.

## Before you run this anywhere real

The verifier must run under an init that reaps (tini, s6, systemd, `docker run --init`), because
every sandboxed run otherwise leaves one zombie and one user namespace behind until the host
cannot create namespaces at all. `../DEPLOYMENT.md` has the measurements, the fix, and the
checks to run on a host.
