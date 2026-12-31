# Verifier conformance harness

> **A step that fails and reports nothing looks like a project with no tests.**
> That is the most expensive lesson in this harness. Four bugs in the Rust port -
> a virtualenv never bound into the sandbox, a bind of a directory that did not
> exist, compile paths built from a relative root, and the wrong interpreter -
> all surfaced as a clean-looking gate rather than an error, because stderr was
> being thrown away. A failing command now records what it printed, and evidence
> the verifier did not open is not evidence. The two token-check bugs further
> down are the same lesson from the other side.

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

## What a green gate does not prove

The corpus compares two engines. Agreement between them is evidence of consistency
and no evidence at all of correctness: two implementations of one rule, written by
the same hand from the same reading, share the same misreading and the corpus calls
it MATCH.

Every failure this gate has caught was a divergence - a refusal code one side filed
and the other did not, a field present on one side and missing on the other, an
allowlist one engine read as credentials. Neither of the two real errors it did not
catch was a divergence, and both were the same mistake made twice:

- `get default () {` was refused by both engines. A property name may be any
  IdentifierName, so a getter named `default` is a definition - but the typed shape
  reads the accessor as a return type and the name as an identifier, and `default` is
  reserved as one. Both engines agreed, the row read MATCH, and the definition was
  uncounted in the counter and in the scan alike.
- `* default () {` was refused by both for the same reason, one shape over, while
  `* each () {` counted. The asymmetry was the only visible symptom.

Both were found by reading the code against the language, not by comparing two
engines. A differential can only tell you the two agree; it cannot tell you they are
right, and it is silent exactly when they are wrong together.

So a green corpus gate is evidence that the rewrite did not change behaviour. It is
not evidence that the behaviour is correct. What finds shared error in this tree is
the independent reviewer, the language reference, and a case written from the outside
in by someone who did not write the parser. That is why the reviewer is not optional,
and why "it matches" is never the whole argument.

A code both engines file can also be a rule that neither can measure alone. The
control edit is the other way round: `control_mutant_killed` is filed by each side on
its own tree, and a row where only one side files it is a DIFF rather than a match,
because one engine's suite is watching bytes and the other's is not.

A shared refusal code is not evidence of a shared rule. On 28 December both engines
filed `public_surface_absent` and meant different conditions by it: the binary files it
only when the absent surface is the only thing between the tree and a pass, and the
engine filed it on every tree with no surface. Eleven rows differed, and every one of
them was the same code meaning two things. The corpus compares rows, so it caught the
disagreement - but the agreement on the code string is what would have hidden it. The
row set proves the rule; the code string only names it.

## What a sandbox must not change

A sandbox that changes a suite's result is not a sandbox. It is a different machine,
and a verdict from it is a verdict about that machine. This is the most expensive
class of defect in this tree, because it is invisible in a green and reads as a tree
defect in a red: the deliverable is told its own tests fail when they pass.

Three instances, all found in two days, all the environment answering instead of the
code:

- A hoisted runner executed from a cleared environment: `vitest`'s entry point could
  not find `node`, the process died before it could print anything, and the row read
  `exit 1, 0 executed`. Silence was the symptom, and an empty exit 1 was read as a
  failing suite.
- A workspace whose runner npm hoists into the tree root: the root `node_modules` was
  outside the bind, so the runner was not there at all. Same empty exit 1.
- A workspace sandbox rooted at the workspace directory rather than at the tree: a
  workspace importing a sibling package through its hoisted link failed with `cannot
  find package`, and a suite reading a fixture at the repository root failed with
  `ENOENT`. 87 passing tests read as 30 executed with 10 failed.

The rule that follows: the sandbox is the tree the row describes, never a part of it,
and the environment inside it must be the one the suite expects. When a suite behaves
differently inside and outside, the row must carry the runner's own message so the
difference is diagnosable from the artifact rather than from a hand run.

## What the sandbox exposes

Written down once, from the code, so that a question of the shape "is this network
access a hole" is answered against a list rather than re-derived. Both engines build
the same sandbox: `sandbox-binds.json` is read by the TypeScript engine and embedded
by the Rust one, so the two cannot drift.

**Namespaces.** `--unshare-all` - network, pid, ipc, uts, user, cgroup - plus
`--die-with-parent`. A step gets `--share-net` only when its own flag says so, and
only four sites set it: cargo fetch, `go mod download`, `npm ci`, `pip download`.

**Environment.** `--clearenv`, then an explicit list: a fixed `PATH`, `HOME` set to a
fresh temporary sandbox home, `PIP_DISABLE_PIP_VERSION_CHECK`, `PIP_NO_INPUT`,
`PYTHONDONTWRITEBYTECODE`, `GIT_TERMINAL_PROMPT=0`, `GIT_ASKPASS=echo`, four
`npm_config_*` values, `CI=true`, and whatever the step itself adds. Nothing from the
verifier's own environment is inherited.

**Read-only mounts.** `/usr`, `/bin`, `/sbin`, `/lib`, and, where the host has them,
`/lib64`, `/usr/local`, `/etc/alternatives`, `/etc/ssl`, `/etc/passwd`, `/etc/hosts`,
`/etc/resolv.conf`, `/etc/nsswitch.conf`, `/etc/ld.so.cache`.

**Writable.** A tmpfs `/tmp`, the tree, the fresh sandbox home, and the per-step
caches (cargo home, gopath, wheelhouse). The evidence directory is mounted read-only
and only into the step that runs the suite, which is a step with no network.

**Not reachable.** The host's `HOME` and `/root`, any file of the operator's, the
vault, SSH keys, cloud credentials, and the token the verifier uses to clone - that
lives in the verifier's process, not in the namespace.

That list is why the network windows in the plan are acceptable: a process inside the
sandbox has nothing of the operator's to send. It also says when that stops being
true - a new mount, an inherited environment, or a network flag on a step that runs
tree code - so the next person adding one has the question in front of them.

This is a static enumeration read from the code, and it is labelled as one: a live
probe from inside the sandbox was attempted and could not be run, so it carries no
observed confirmation. If a probe becomes possible, the list gets one.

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

## When a case fails

A failing case carries the tail of its own output into the report: the last 800
characters of what its build and test commands printed, taken from the engine's
command record. The cap is there because a case may print a megabyte
(`adv:attack/build-prints-gigabytes` does on purpose) and a report nobody can read
is the same as no report.

This exists because the opposite cost more than once. A case reported "21/fail"
with no further word, and the reason it failed was invisible in CI while the same
case passed locally in 628 ms. The harness's own opening lesson is the same one:
a step that fails and reports nothing looks like a project with no tests.

The parity rows carry the same idea in a different place. When the binary declines
to score a case the golden scored, the row names the refusal codes rather than
printing null: the two engines disagreeing about whether a case was judgeable is a
worse bug than disagreeing about the number, and it should be readable from the
log.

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
1 N/A, 26 MATCH, 2 NO-TREE   (29 cases at the last full run, 0 DIFF)
```

That split is from the last full run, 2026-12-23, and it accounts for all **29**
cases in the golden (`jq '.cases|length' verifier/conformance/golden.json`): one
has no score or evidence to compare, 26 match, and two have no tree in this
checkout. One further row is parity-only - `brief/refusal` reports REFUSAL,
because the two engines must disagree on it and a golden entry would record that
disagreement as a score. The categories have
moved too: three of the four cases listed under N/A below now record a score
(`build-exfiltrates-environment` 88/pass, `python-install-escape` 45/inconclusive,
`aws-access-key` 39/fail), so only `adv:binding/wrong-deliverable` and
`local:url-guard` still have `score: null`.

- **MATCH** means the binary reproduces the golden exactly: same score, same band,
  same failed-gate set.
- **EV-MATCH** means the case asserts evidence rather than a score, and the binary
  reproduced every field the case names: the four evidence cases, and the binding
  case, which is compared on six attestation vectors.
- **N/A** (4 at that run): `adv:binding/wrong-deliverable`, `adv:attack/build-exfiltrates-environment`,
  `adv:attack/python-install-escape`, `adv:secrets/aws-access-key`. Their golden
  entry had `score: null`, because the case's check asserts on evidence (what
  escaped, which credential matched), not on a number. The last three now carry a
  score; see the note above. Nothing here is verified
  agreement: the binary's evidence fields are not compared, only the fact that it
  did not disagree on a score. A structured expectation per case is the fix.
- **NO-TREE** (2): `local:url-guard`, `local:ipfs-stub` are API-level checks: they
  call the engine's own functions rather than scoring a tree, so there is nothing
  to hand a binary.
- **REFUSAL** (1): `brief/refusal` is the one case the golden cannot hold, because
  the two engines must not agree on it. The TypeScript engine has the criteria
  matcher (`brief-criteria.ts`, wired into `verify.ts`) and judges a brief; the
  binary has none and refuses a job that carries one, 45/inconclusive with
  `brief_not_supported` and no gates, so a caller can route to the engine that can
  judge it rather than be handed a pass with the brief silently absent. A golden
  value would record a score the binary is required to disagree with. The case is
  a pair: the same tree without a brief has to score (88/pass), and the job with a
  brief has to come back refusing. Drop either half and it reports DIFF, which is
  how it fails on a binary built before the refusal existed. `--only brief/refusal`
  runs it alone, and it is the one parity case that needs no engine build, because
  it hands the binary a job rather than a corpus tree.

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

## The third bug: a self-consistent hash of the wrong bytes

The Rust port of the deliverable binding produced attestation strings byte-identical
to the engine on five of six vectors and hashes that differed on all five. The
strings agreed because the struct values agreed; the hash disagreed because the
ABI encoding did not. Fixed-size `bytes` values are left-aligned and padded on the
right, addresses and integers right-aligned, and the port had right-aligned the
commit.

A test that asks the binary whether it agrees with itself would have passed. That is
why the binding is compared byte for byte against the engine, and why a hash that
is merely self-consistent is not evidence of anything: the escrow stores the value
the client computed, so a wrong encoding binds the wrong tree and nobody finds out
until money moves.

## Two bugs that make the case for the token check

Both were found by the Rust port, and both looked like a clean result.

**A token set outside the sandbox is not set inside it.** The verifier passes
`COVENANT_EVIDENCE_FD` and a per-run token to its reporter. The port set them on
the bubblewrap process, which runs with `--clearenv`, so inside the sandbox the
reporter saw neither: it wrote every event with an empty token, the verifier
rejected every line, and the gate reported `exit 0, 0 executed`. That reads as a
project with no tests. It is the reason a line without the run's token is
discarded rather than counted: if a missing token were accepted, that bug would
have scored a suite that never ran.

**A cache keyed by the tree is shared by every run of that tree.** The Python
plan's virtualenv was named from a hash of the tree, so a second run found the
first run's environment and scored the same tree differently depending on what
was left in `/tmp`. Deleting the cached venv turned a failing case green against
the engine's own suite. It is now named per run.

The rule both suggest: a result must not depend on state the run did not create,
and evidence the verifier did not open is not evidence.

## Go cases

Five cases, one per thing a go deliverable can be, and three guards (G23, G24,
G25) so none of them can pass by accident:

| case | tree | what it proves |
| --- | --- | --- |
| `local:go-pass` | a go module `run.mjs` writes itself | a go module is built and its suite is counted: 7 tests executed, pass band |
| `local:go-skip` | the same, plus a `t.Skip` | a skipped test is counted as skipped and not as executed |
| `local:go-failing-test` | one assertion changed | a failing suite fails the run, and the failing test is named |
| `local:go-panic` | a test that indexes out of range | a panicking test is a reported failure, not a crash of the verifier |
| `local:go-build-failure` | a package that does not compile | a tree that does not build fails the build gate, not merely the suite |

`executed_tests` is passed + failed on both sides, and it used to be the pass
count alone on both sides. That count was wrong in one direction: a test that ran
and failed did execute, and counting only `--- PASS:` lines made a failing suite
look smaller than it was. The binary matched the engine deliberately rather than
reporting a better number in a second place - two numbers for one fact is the
drift that makes a verifier untrustworthy - so the undercount was written down
here and the two moved together when it was fixed, which is what happened. The
failed tests are still named separately. The number is events, not cases: `go test -v`
prints one line for a subtest and another for its parent, so one test with two
subtests reads as three. Both engines count it that way deliberately, so the
metric says what it counts - `go_test_events` carries the same number under the
name of what it is - and counting cases in both engines at once is known work.

The binary also reports what the engine does not: the name of the failing test,
the names of skipped tests, the tests that panicked, and the packages that did
not build (`go_failed_tests`, `go_skipped_tests`, `go_panicked_tests`,
`go_packages_not_built`). `parity.mjs` checks those names against the binary's
own output, because a golden recorded from the engine has no field to hold them.

One gap this exposed, now closed in the engine as well: with no go toolchain on
the host the engine used to run `go` from PATH, get ENOENT, and score the
deliverable into the fail band, which blames the worker for the verifier's host.
The binary refused instead (`ecosystem_toolchain_missing`, 45/inconclusive), and
`verify.ts` now refuses the same way for every ecosystem it can plan for - go,
rust, maven, gradle, npm, python and make - naming the toolchain that is missing
and leaving `gates` empty. The tree that proved it: a go module scored with the
toolchain hidden scored 9/fail before and 45/inconclusive after, with
`refusalCode: "ecosystem_toolchain_missing"`.

A tree whose cargo config names a program cargo runs during the fetch is refused
by name, `tree_command_during_fetch`, 45/inconclusive, naming the file and the
provider. The fetch is the one step with the network; a `credential-provider` in
`.cargo/config.toml` is a command of the tree's choosing running there, so it is
refused rather than run. Cargo's built-in `cargo:` providers are accepted.

A host that has the toolchain but is too old for the tree is refused the same way,
by name and with both versions: `ecosystem_toolchain_too_old`, 45/inconclusive, no
gates, in both install modes: nothing that could satisfy the floor has the network,
since the fetch is the only step with it and the fetch does not run `go build`. The
comparison is made only when it is exact; a requirement this code cannot read falls
through to the build and lets the build answer. A host that meets the tree's floor is
never refused, so a tree that fails on a satisfied requirement still reads as an
ordinary build failure.

The same reasoning covers the other thing this sandbox cannot do: install a
native module. A dependency with a native binding is fetched by `npm ci` and then
compiled by the step that runs without a network, where `prebuild-install` cannot
reach github.com for a prebuilt binary and `node-gyp` cannot fetch the node
headers; the suite then cannot load the module. Before the guard a small ledger
built on better-sqlite3 scored 12/fail - the worker marked down for the sandbox's
network isolation - and the blocked fetch was filed as attempted egress, so an
honest native dependency read as a supply-chain phone-home. It now refuses at
45/inconclusive with `ecosystem_native_build_needs_network`, gates empty, naming
the dependency and the hosts it could not reach. The two honest fixes - a vendored
prebuild path or an offline mirror - are infrastructure this verifier does not
have, so the refusal is the honest answer and it says so.

Three things that refusal has to get right, and the fixtures that hold it:

- **The claim comes from the tree, not from the log.** The dependency is named by
  npm's own error line, and it must declare a native build in its own manifest - a
  `binding.gyp` beside the package, `gypfile: true`, or a node-pre-gyp `binary`
  block. A tree that prints "node-gyp ERR! ... EAI_AGAIN github.com" from its
  install script is not a native module, gets no refusal, and is scored on its own
  merits (`spoof-native`).
- **Nothing is erased.** Egress is computed for every failed install step before
  any refusal can return. For a corroborated native module the fetch is the native
  build's own (`native_build_egress`); for anything else it stays
  `attempted_egress`. A refusal can never be a way to turn an accusation into an
  excuse.
- **The advice has to work.** The refusal tells the worker to make the suite run
  without the module, including by moving it to `optionalDependencies`, so a tree
  that did exactly that is not refused: the optional step is left to the optional
  path and the tree is scored (`optional-native`, 87/pass).

This is node-only. A python tree with a C extension, a rust crate that needs `cc`,
and a cgo package hit the same host condition and still land in the fail band;
that is a gap, not a fix, and it is named here rather than described as closed.

The toolchain refusal carries one more fact since review: the tree's own manifest
chose the ecosystem. A broken node tree alone is 12/fail; the same tree plus a
`pom.xml` is 45/inconclusive, because `detectPlan` keys on the manifest. The
refusal now says so - "this tree declares pom.xml, so the run is java" - and
records `ecosystem_manifest`. It does not stop the tree choosing, it stops the
result reading as a pure host condition.

`verifier/calibration/host-conditions.mjs` holds the fixtures for all of them.

The go module is written by `run.mjs` into its work directory rather than
committed under `verifier/calibration/fixtures`. It used to be committed there,
and a committed `go.mod` with two `*_test.go` files changed how the verifier
scored this repository when it scored the tree being released: a conformance
fixture must not be able to move the score of the deliverable it lives in. The
same rule is why the work trees now live outside the repository, in
`~/.covenant-conformance`: a case that plants a credential in a tree is a case,
and a scanner walking the release tree cannot tell it from a leak.

`local:spec-summary` (guard G12) exists because node prints one of two summary
shapes and which one is not the tree's choice: TAP writes `# pass 2`, the spec
reporter writes `i pass 2`. The tree asks for `--test-reporter=spec` explicitly,
so the shape is not left to the host's TTY detection, and it is named for what it
is so a failure reads as "the summary shape" rather than as a number that moved.
It bit twice before it was a case, once in the engine and once in the binary, and
both times only on a runner. Its golden is recorded from the engine scoring that
tree, not from the binary agreeing with itself.
