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

**Score a tree** (conformance only): `--tree <dir>` in the job, or

```
covenant-verifier conformance --case <id> --tree <dir> --out <file> [--depth quick] [--install]
```

`--install` allows dependency installation. It is off for conformance because
the corpus records its cases without installation.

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

## Parity

Against the TypeScript engine's goldens, on a host with namespaces available:

```
4 N/A, 15 MATCH, 2 NO-TREE     (21 cases, 0 DIFF)
```

`N/A` are cases whose golden records evidence rather than a score; `NO-TREE` are
API-level checks with no tree to hand a binary. Neither counts as agreement.
`verifier/conformance/README.md` explains both, and how to reproduce.

## Not implemented yet

Named so nobody assumes otherwise: install orchestration for go, cargo, maven and
gradle (only node, python and make have plans); the verifier-owned test reporter
and its toolchain integrity check, so `tests_execute` tallies the runner's stdout
today; jest, mocha and vitest output families; the IPFS path, deliverable
binding, review queue, verdict signing and the service surface; and the v4
brief/criteria gates.

## Deployment

Read `../DEPLOYMENT.md` before running this anywhere real. The short version: run
it under an init that reaps, because a sandboxed run otherwise leaks a zombie and
a user namespace until the host cannot create namespaces at all. This binary also
sets `PR_SET_CHILD_SUBREAPER` and reaps its own orphans, which covers the leak for
this process but not for anything that spawns it.
