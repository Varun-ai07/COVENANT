# covenant-verifier (Rust)

A keyless verifier: it takes a deliverable and returns a score it can defend.
No model, no network key, no service account. Every number comes from something
it ran or something it read.

## Build

```
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --release
cargo test --release
```

## Known limits of the mutation clause

Two accuracy notes, both reported rather than hidden:

- The mutation probe repeats the first segment of a multi-segment command, so a
  `node --test a && node --test b` suite's mutation metric describes part of it.
- Stillborn exclusion reads the events on the verifier's pipe, so it only fires where
  the command carries the evidence token. A jest, mocha or vitest mutant that dies at
  module load is still counted as a kill.

Both become moot when instrumented coverage lands, because coverage does not care
whether a mutant loaded.

## Two modes

**Score a job.** Reads a JSON job on stdin:

```
covenant-verifier score < job.json
```

The job names the deliverable as a repository and a pinned commit
(`submission.repo_url`, `submission.commit`). The verifier fetches it itself:
`git init` + `fetch --depth 1 <url> <sha>` + checkout, falling back to a full
fetch and checkout of the same commit when a host refuses fetch-by-sha or the sha
is short. The commit that is actually on disk is reported in
`metrics.resolved_commit`, because a branch tip moves.

A job it will not fetch is refused with a code, not an exception:

| code | when |
| --- | --- |
| `repo_url_invalid` | not an HTTPS GitHub/GitLab/Bitbucket owner/repo URL |
| `commit_invalid` | not a 7 to 40 character hex sha |
| `commit_not_found` | the sha is not in that repository |
| `repo_unreachable` | git could not fetch it, with git's own reason |

A host that cannot prepare the run is a refusal with its own code, not a verdict about the
tree. It is 45/inconclusive with the sentence in `metrics.environment_error` and the same
sentence in `refusals`:

| code | when |
| --- | --- |
| `sandbox_home_unavailable` | the temp root, a sandbox home, its log files, an evidence directory or a compile check's sandbox could not be created on this host; the sentence names the path |
| `sandbox_unavailable` | the host could not start a sandbox at all: a namespaced step failed with bwrap's own error and a re-probe agreed, so nothing the tree did was measured; a namespace limit is a threshold, so this is the verifier's condition and never a verdict about the tree |
| `evidence_pipe_unavailable` | the verifier could not open the pipe its reporter writes on; the suite is not run at all rather than run a second time without evidence |
| `dependency_install_failed` | a planned install step ran and failed; the gates after it ran against a plan whose dependencies are incomplete, and `metrics.install_truncated` names the step |
| `dependency_spec_rejected` | the tree declared a dependency that is not a bare package name - a path, a VCS URL or a direct archive reference - so it was refused before anything ran; a step that then failed for want of it is not filed separately, because that failure is this one wearing a different coat |
| `dependencies_unavailable` | the plan needs packages this host cannot supply, so the install never ran and the gates after it are not a verdict about the tree; the row says which packages were wanted |
| `test_command_refused` | the plan refused the tree's declared test command, so nothing was executed and no test evidence exists; the sentence names the command and why it was refused |

**Score a tree** (conformance only): `--tree <dir>` in the job, or

```
covenant-verifier conformance --case <id> --tree <dir> --out <file> [--depth quick] [--install] [--brief <uri> [--brief-hash <sha256>]]
```

`--install` allows dependency installation. It is off for conformance because
the corpus records its cases without installation. `--brief` is how a job that
carries a brief is expressed at all: the corpus materialises trees, not job
documents, so without it the refusal below could not be tested.

## What it checks

The gates are the engine's, in the engine's order, with the engine's weights:
`build` 12, `tests_execute` 12, `assertions` 6, `code_substance` 5,
`test_substance` 4, plus the weightless `sandbox`, `tree`, `runner` and
`secrets`. Failing any of them drops the run into the fail band, whose ceiling is
39; a run that proved nothing is 45/inconclusive; a run that passed every gate
scores 80 plus signals.

A build counts when a compiler left an artefact or when the verifier's own
compile of the sources succeeds, never because a script exited 0. A suite counts
when a runner the verifier chose reported tests, not when a script printed a
summary. A live credential drops the run to the fail band whatever else passed.

### Writing a detector

A detector that scans source always contains the strings it looks for, and this
file is inside the trees it scans. Written out whole, a pattern is a live
credential in the verifier's own tree: the host's secret scanner flags it, and
the `secrets` gate fails the protocol's own repository, which scored 39 with a
margin of 0 because three PEM headers sat in `main.rs`.

So a detector never spells its own literal. Assemble it from parts that cannot
appear together in prose:

```rust
const PEM_HEADERS: [&str; 3] = [
    concat!("-----BEGIN ", "RSA PRIVATE KEY-----"),
    // ...
];
```

`concat!` is resolved at compile time, so the runtime pattern is byte-identical
to the one that would have been written out. A shared list of values that both
engines read is stored as SHA-256 hashes for the same reason: `published-dev-keys.json`
names a publisher and a source per entry and no value. A rule about how a
detector is written, in a comment or a PR body, is violated within hours; make
the literal impossible to write whole.

## Parity

Against the TypeScript engine's goldens, on a host with namespaces available:

```
1 N/A, 26 MATCH, 2 NO-TREE     (29 cases at the last full run, 0 DIFF)
```

That split is from the last full run, 2026-12-23, and accounts for all 29 cases in
the golden: one has no score or evidence to compare, 26 match, and two have no tree
in the checkout. `brief/refusal` is parity-only and reports REFUSAL, because the
two engines must disagree there.

`N/A` are cases whose golden records evidence rather than a score; `NO-TREE` are
API-level checks with no tree to hand a binary. Neither counts as agreement.
`verifier/conformance/README.md` explains both, and how to reproduce.

## Not implemented yet

Named so nobody assumes otherwise: install orchestration for cargo, maven and
gradle (node, python, make and go have plans); the verifier-owned test reporter
for anything but node, so a go suite is tallied from the runner's own `-json`
events but a rust or java suite would still be read off stdout; jest, mocha and
vitest output families; the IPFS path, the review queue, verdict signing and the
service surface; and the criteria gate for a brief, which is not implemented and
is refused by name instead (see below).

## A brief is refused, not ignored

A job may carry a brief (`brief.uri`, `brief.doc_hash`), and a brief is the whole
point of the product: work is judged against what was asked for. This engine has
no criteria matcher. Until recently the field was deserialised and never read, so
a job that carried one was scored as if there were none and came back pass at 88
with the criteria gate silently absent - the caller could not tell that pass from
a pass against the brief.

It is refused instead: 45/inconclusive, `gates` empty, one refusal with the code
`brief_not_supported`, before anything is fetched or run. The alternative -
porting the matcher half way - would refuse honest work over a criterion that
failed to parse, which is a worse failure than declining to judge. The TypeScript
engine has the matcher (`mcp/src/lib/brief-criteria.ts`) and judges briefs; the
code is what a caller routes on, so a caller that wants the job judged goes
there.

```
echo '{"job_id":"j","protocol":1,...,"brief":{"uri":"covenant://brief?v=1&name=x","doc_hash":"..."}}' \
  | covenant-verifier score
{"band":"inconclusive","gates":[],"refusals":[{"code":"brief_not_supported",...}],"verdict":{"score":45,"passed":false,...}}
```

## Ecosystems

What a deliverable's ecosystem gets, as it stands:

| ecosystem | what happens |
| --- | --- |
| node (`package.json`) | scores. Installs with `npm ci`/`npm install` (lifecycle scripts off, network on) then `npm rebuild --offline`, runs the project's build, and runs the suite through the verifier's own reporter. |
| python (`pyproject.toml`, `setup.py`, `*.py`) | scores. Per-run virtualenv, `pip download` into a wheelhouse, `pip install --no-index`, `compileall`, then pytest through the verifier's bootstrap. |
| make (`GNUmakefile`, `makefile` or `Makefile` with `test:`) | scores. `make test`, plus `make build` when the make file declares it. The three names are make's own order: the first one present is the tree's make file, and the others are not read. |
| go (`go.mod`) | scores. `go build ./...` with the toolchain mounted and a verifier-owned module cache, then `go test ./... -json -count=1`, parsed per test. With no go toolchain on the host it refuses: `ecosystem_toolchain_missing`, 45/inconclusive, naming go. |
| rust (`Cargo.toml`) | refused, same code, naming cargo. |
| java (`pom.xml`, `build.gradle`, `build.gradle.kts`) | refused, same code, naming maven or gradle. |

A refusal is the honest answer and it appears in `refusals[]` on every run, so a
caller sees it rather than discovering it as a zero. Two codes, because they are
two different facts: `ecosystem_not_supported` means this verifier has no plan
for the ecosystem at all, `ecosystem_toolchain_missing` means it has one and this
host cannot run it.

A job document that parses and declares a protocol other than 1 is refused by name,
`protocol_not_supported`, 45/inconclusive with no gates, and the sentence names both the
version received and the version this binary implements - a caller that reads only
"unsupported" cannot tell whether it is ahead of this binary or behind it, and those need
opposite answers. This is a refusal rather than an error on purpose: an error says the
document is wrong, and a document written for another protocol is not wrong, it is one this
binary cannot read. The refusal is only promised for a document that parsed under this
version's schema: a document whose fields changed fails the parse first and keeps the error,
because it cannot be read far enough to name a protocol at all.

A suite that fails on an edit which changes no token is refused too,
`control_mutant_killed`, 45/inconclusive with no gates. Before a sample is scored, one
blank line is inserted between two adjacent top-level statements in a source file,
after checking that the non-whitespace bytes are unchanged and that the boundary is
not inside a string or a comment. A formatter, a linter and a hash of the source all
treat that edit differently: the first two accept it and a hash fails it. A suite that
fails on it is watching bytes rather than behaviour, and its mutation kills cannot be
told apart from a comparison of the source text - so the verifier declines to score
substance instead of scoring it as zero. `mutation_control` records what happened
(`survived`, `killed` or `no_insertion_point`), and a file with one top-level statement
has no insertion point, which is recorded and does not read as a suite that passed the
control.

A tree that names a program cargo would run during the fetch is refused by name,
`tree_command_during_fetch`, 45/inconclusive. The fetch is the only step with the
network, and cargo reads `.cargo/config.toml` from the tree, so a
`credential-provider` there runs a command of the tree's choosing before anything
is built. Cargo's own `cargo:`-prefixed providers are accepted unchanged.

A host that has the toolchain and is too old for the tree is a third fact:
`ecosystem_toolchain_too_old`, 45/inconclusive, naming the version the tree's
manifest declares and the version the host has. It holds in both install modes,
because nothing that could satisfy the floor has the network: the fetch is the only
step with it, and the fetch does not run `go build`. It is raised only when the
comparison is exact; a requirement this code cannot read falls through to the build.

A third fact is about install rather than the toolchain, and the TypeScript engine
reports it under `ecosystem_native_build_needs_network`: the deliverable depends on
a native module, and the step that compiles one runs without a network, so
`prebuild-install` has nowhere to fetch a binary and `node-gyp` cannot fetch the
node headers. The tree is refused at 45/inconclusive, gates empty, with the
dependency and the hosts it could not reach named in the detail, because the
alternative is scoring an honest tree into the fail band for the sandbox's
isolation. The claim is corroborated from the installed package's own manifest
(binding.gyp, gypfile, a node-pre-gyp binary block), never from text the tree
printed, and a dependency the tree itself made optional is left to the optional
path so the tree can still be scored.

This refusal is **node-only today**. A python tree with a C extension, a rust
crate that needs `cc`, and a cgo package hit the same condition and still fail for
it; that is a gap in coverage, not a closed case, and it is written here rather
than left to be discovered. This binary does not plan a node install yet, so it
cannot reach the condition at all; when it does, it owes the same code.

## Go

A go tree is built and tested the way a go developer would, and every number
comes from an event the runner emitted rather than from a line the code under
test could have printed:

- `go build ./...` first. The toolchain is resolved on the host and mounted
  read-only, because a toolchain under `/usr/local` is not on the sandbox PATH
  and a build step that cannot find its compiler is not the worker's fault.
- `go test ./... -json -count=1` next. Each `pass`, `fail` and `skip` event is
  read per test, so the run can name the test that failed, count a skipped test
  without crediting it as executed, and tell three different failures apart:
  a test that failed, a test that panicked, and a package that never compiled.
  A package's `fail` event with no failing test under it is the last of those.
- `executed_tests` is passed + failed, on both sides. It used to be the pass
  count alone, on both sides: the engine counted `--- PASS:` lines and this
  binary matched it on purpose, because two numbers for one fact across two
  implementations of one verdict is the drift that makes a verifier untrustworthy.
  The count was wrong in one direction - a test that ran and failed did execute,
  so a failing suite undercounted by its failures - and it was fixed in both at
  once rather than in one place. `go_passed` still reports the passes alone, and
  the failed tests are named separately (`go_failed_tests`).
- `GOMODCACHE` is verifier-owned, read-only while the build runs, and the only
  cache that survives a run. The build cache is not shared: it is the sandbox's
  own ephemeral HOME, gone with the run. A shared build cache would be a second
  dependency source beside the module cache, so the same deliverable could score
  differently cold than warm, and a verdict that depends on what the verifier
  happened to verify before is not a verdict. It costs about twenty seconds a
  run to recompile the standard library, which is the cheaper of the two prices.
- With `--install`, `go mod download` runs with the network and the module cache
  writable, and only that step. Without it the build is offline: a module whose
  dependencies are not already cached fails the build, and the run says so.

What a go deliverable still cannot get from this verifier:

- a tree with no `go.mod` (GOPATH-era layout, or a workspace with `go.work`)
  is not recognised as go at all, and scores as an ecosystem with no plan;
- `cgo` is not exercised: there is no C toolchain in the sandbox, so a cgo
  package either fails the build or silently builds without it;
- vendored dependencies (`vendor/`) are ignored, so a tree that only builds from
  its vendor directory fails offline;
- a multi-module workspace is treated as one module, so a submodule with its own
  `go.mod` is not built on its own terms;
- `go vet`, coverage and race detection are not run.

## Deliverable binding

A job names its deliverable as a repository and a commit, and the escrow stores
one bytes32 for it. `covenant-verifier binding` reads a JSON request on stdin and
answers in the same shape, so a caller does not learn two protocols:

```
echo '{"op":"encode","input":{"repoUrl":"https://github.com/a/b","commit":"..."}}' | covenant-verifier binding
{"attestation":"covenant://repo?v=1&...","hash":"0x...","ok":true}
```

Operations: `encode` (struct plus the canonical string form), `decode` (the
repository and the raw commit a client is paying for), `hash` (the bytes32 the
escrow stores), `struct` (the twelve fields), `verify` (every check a stranger can
make, against the task the caller expects), `abi` (the twelve words the hash is
taken over, so a mismatch can be read rather than guessed at).

The encoding is byte-identical to the engine's on six recorded vectors - a normal
deliverable, an empty one, paths that normalise differently, a large artefact
hash, a commit that is not a commit, and a string that is not an attestation -
comparing the string form, the hash and the decode. `verifier/conformance/record-binding.mjs`
records them and `--check` compares.

What it does not cover:

- **The signature.** Every field is checked and the key fingerprint recomputed,
  but recovering an ECDSA signer needs secp256k1, which this binary does not
  carry. Once the fields and the tree pass it answers with the same refusal
  document a score returns - band `inconclusive`, score 45, no gates, one refusal
  carrying `signer_recovery_not_supported` - rather than an error string, so a
  caller can tell "not judged here" from "this record is wrong" and route to an
  engine that can recover a signer. `verifier/conformance/binding-verify.mjs`
  can be run by hand to check the document rather than only the code; no workflow
  runs it yet, so the Rust unit test is what guards this shape in CI.

  This is a division of labour, not a hole. Authorship is proven on chain, where
  `CovenantEscrow._validateAttestation` already checks the version, task, chain,
  escrow, `worker == msg.sender`, the non-zero commit and tree, both hashes, the
  key material and its fingerprint, the freshness window, and recovers the signer
  with `ECDSA.recover`, reverting `InvalidAttestationSignature` when it is not the
  worker (contracts/contracts/v5/core/CovenantEscrow.sol, v5). A verifier that
  re-proved the signature off chain would be repeating work the escrow has already
  enforced with the only keys that matter.

  What the chain cannot do is check that `artifactHash` is the tree of the commit
  the record names, because it has no repository to walk. That is this binary's
  job, and it is why the tree check above exists.
- **The chain.** There is no chain read, so the binary cannot compare the record
  against the hash the escrow actually holds. It takes the expected task, chain
  and escrow from the caller and refuses a mismatch, which is as far as a keyless
  binary can go without an RPC. Those expectations are **required**: no task, chain
  and escrow means `expectation_required`, not a silent pass. The only way past it
  is `iUnderstandThisDoesNotBindToATask: true`, named that way on purpose.
- **The tree.** Checked now: the binary resolves `commit:path` with git, hashes the
  tree id, and refuses `tree_id_mismatch` when the record carries a different one.
  It needs a repository to check against, so `verify` also requires `repoPath` and
  refuses `tree_id_unverified` without one. `binding-verify.mjs` proves it on a
  forged pair built from this checkout.
- **IPFS deliverables**, the review queue and the record store: no CID path, no
  state. A caller keeps the records.

## Deployment

Read `../DEPLOYMENT.md` before running this anywhere real. The short version: run
it under an init that reaps, because a sandboxed run otherwise leaks a zombie and
a user namespace until the host cannot create namespaces at all. This binary also
sets `PR_SET_CHILD_SUBREAPER` and reaps its own orphans, which covers the leak for
this process but not for anything that spawns it.
