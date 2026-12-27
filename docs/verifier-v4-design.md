# The COVENANT verifier, v4

**Deep code review and acceptance criteria, in a keyless Rust binary**

Design document. 20 December 2026. No implementation.


---

**The design in short**

- One engine answers two questions: does this work, and does it do what the task asked. The current engine answers the first only partially and the second not at all.
- Three layers by evidentiary kind: executed facts, derived facts, interpreted claims. A claim counts only when it is converted into one of the first two.
- The model never produces a score. It produces findings with citations; a reproduced probe or a runnable rule is what makes them count.
- The score stays a band code: 0-39 fail, 40-69 undetermined, 80-100 pass, and 70-79 unreachable. Gates weigh 39, quality ranks the pass band out of 20.
- A blocker forces the fail band, a major finding caps the pass band at 84, an unverifiable required criterion caps the run at 69.
- Rust is a lane, not a bolt-on: fetch, build with an artefact proof, nextest, clippy at the forced warn level, audit, AST rules, mutation. Today the lane cannot build a crate with a dependency.
- Acceptance criteria live in a brief bound to the task's meta_hash before funding, and each one is checked, failed or refused with evidence.
- The verifier becomes a keyless Rust binary: it cannot sign, submit, or score a tree it did not hash. The server keeps the key and the chain client.
- The rewrite ports the guards first: 22 of them, each with a fixture, a reason code and a mutation test that proves the harness notices when a guard is removed.


## 1. What the engine does today, in its own terms

The verifier answers one question well: did this repository build, and did a real test suite execute and pass. That question is worth answering, and the current engine answers it more carefully than most CI systems. It is not the question the owner is asking.

Everything below is read from the code at `github.com/Varun-ai07/COVENANT`.

| Fact | Where | Why it matters |
| --- | --- | --- |
| The score is a band code, not a linear quality measure: 0-39 fail, 40-69 undetermined, 80-100 pass. | `mcp/src/lib/verify.ts`, header and the band block | The release threshold of 70 sits in an empty gap. No score can land near it, so jitter cannot flip a verdict. This is the best property the engine has, and v4 keeps it. |
| Five gates decide the band: build, tests execute, assertions, code substance, test substance. Weights 12 + 12 + 6 + 5 + 4 = 39, so a gate-passing junk repository cannot reach 40, let alone 70. | `GATE_WEIGHTS`, `FAIL_BAND_MAX` | Gates are never averaged away. Correct, and v4 keeps it. |
| Six signals rank a passing repository inside 80-100, capped at 20 points: test volume, assertion volume, structure, documentation, security, hygiene. | `scoreRepository`, the signal block | A clean, well documented repository with an irrelevant implementation reaches 98. |
| The task's requirements reach the scorer as a string that is only echoed into the summary. The auto-verifier passes the literal `task <id>`. | `buildSummary`; `mcp/src/auto-verifier.ts`, `verifyRepo` | Question 2 is not answered at all today. A repository that implements nothing and a repository that implements everything score the same. |
| On chain, a task stores one `bytes32` (`metaHash`), the amount, the deadline and the status. The description is hashed with `keccak256` before it is stored, so the chain holds a commitment to the brief and not the brief. | `contracts/contracts/v5/core/CovenantEscrow.sol`, `TaskStorage`; `corven-task.ts`, `create` | Acceptance criteria can be bound to a task, but not recovered from the chain alone. Section 9 solves the discovery problem. |
| The verdict is EIP-712 over `(taskId, worker, deliverableHash, score, nonce, issuedAt)`, with the threshold snapshotted at acceptance and a one-day maximum age. | `verdict.ts`; `CovenantEscrow.sol`, `VerdictRecord` | The chain binds the number and the submission, not the reasoning. The report is off chain and its integrity is a separate problem (Section 2). |
| Rust is detected by `Cargo.toml` and then run as `cargo build --offline` and `cargo test --offline`, with no dependency fetch phase, and the test count is read from `test result:` lines on stdout. | `detectPlan`; `tallyTests`, family `cargo` | Any Rust crate with a dependency fails the build gate, because the sandbox has no network and nothing was fetched. Rust is a bolt-on, not a lane. |
| The calibration corpus is four good projects (the protocol itself, `go-cmp`, `itsdangerous`, `express`) and eight junk fixtures, with a contract: every bad case at or below 39, every good case at or above 80, margin at least 30. | `verifier/calibration/` | This corpus is the asset that makes a rewrite safe. Section 12 turns it into a conformance harness. |
| The engine writes down its own blind spots, including "code that is real but wrong", "a suite copied from the same repository", and "a build script that exits 0 without compiling". | `verifier/calibration/README.md` | The author already knows the ceiling. v4 lowers it, and names what is left. |

One correction to the brief: `mcp/evidence/` does not exist on `main`. It exists on the branch `verifier/real-auto-verifier`, together with the newer engine. `main` carries engine `covenant-verifier/3.0.0`; the branch carries `3.1.0` (package version 3.1.4 on both). The branch adds a secrets gate, a tree hash, a refusal of vendored runners, a build-artefact proof, a mandatory sandbox, and a reporter the verifier owns: per-test events arrive on a pipe the verifier opened, tagged with a per-run token, so a tree cannot rewrite its own score. v4 is designed against the branch, because that is the newer engine and the one the published package carries.

### The two failures worth naming

**The 98.** A repository that builds, tests, and has a tidy structure and a good README scores 98 while implementing none of the task. The verifier has no way to tell it from the deliverable the client asked for, because it never reads the brief.

**The junk crate that builds.** A Rust crate with `unwrap()` on every input path, a public function that returns `Result` and panics instead, an `unsafe` block with no justification, three ignored tests and a lockfile with a known advisory scores in the pass band today. Every one of those facts is mechanically visible to tools the verifier does not run.

Both failures have the same shape: the engine measures execution and never measures the code.

---

## 2. The shape: one keyless binary

The verifier is being rewritten as a standalone Rust binary and service. The reasons are right, and one of them is a security fault in the current arrangement rather than a preference: the engine shares a process with the signing key and with the tool surface the worker's own agent talks to. An engine that parses attacker-controlled output all day should not be in the same process as a key.

### What it is

One statically linked binary, `covenant-verifier`, with two run modes:

- **one-shot**: a job document on stdin, a result document on stdout, exit code meaningful;
- **service**: a Unix socket (default) or loopback HTTP with a per-job bearer token, a bounded queue, and one scratch directory per job.

Both modes run the same pipeline. The service adds admission control, not capability.

### What it needs

A Linux host with user namespaces and `bwrap` available, a writable scratch root, and a warm toolchain cache it manages itself (the Rust toolchain, `cargo-nextest`, `cargo-audit`, `cargo-deny`, `cargo-mutants`, `cargo-llvm-cov`, `cargo-geiger`; node, python, go toolchains for their lanes). It needs read access to the registries during the fetch phase and nothing else from the network.

It does not need a wallet, an RPC endpoint, a chain id it trusts, a private key, or a database. A verifier that cannot reach the chain cannot be talked into a wrong chain.

### What it returns

A result document with four parts, each separately hashed:

1. **the verdict payload**, unsigned: `task_id`, `worker`, `deliverable_hash`, `score`, `nonce`, `issued_at`, `passed`. Exactly the fields the escrow's EIP-712 type expects, and nothing else. The binary cannot sign it.
2. **the report**, the human-readable reasoning: gates with reasons, criteria with results, findings with citations, the score trace.
3. **the evidence bundle**: the command lines that ran with their exit codes and the tail of their output, the tool manifest with versions and config hashes, the tree hash, the per-file hashes, the analyser artefacts by content hash. The bundle is content addressed; its digest is returned.
4. **the refusals**: everything the verifier declined to judge, each with a reason code. A refusal is a result, not an absence. This is the part that makes a criterion it cannot check visible instead of silent.

A job document carries: `job_id`, protocol version, the task facts read from chain by the caller (task id, chain id, escrow, client, worker, `meta_hash`, the submitted `deliverable_hash`), the submission (`repo_url`, `commit`), the brief (`uri`, `doc_hash`), a depth, an engine policy profile, and a wall-clock limit. The verifier re-reads nothing from chain; it re-derives everything it can from the bytes it fetched, and it refuses when a re-derivation disagrees with what it was told.

### What it must never be able to do with the client's money

This is the acceptance test for the interface, not a guideline:

- **It cannot sign.** No key material, no wallet library, no RPC client, no keystore path in its configuration. If a compromised verifier is fully owned by a worker, the worst it can produce is a false claim that no key-holder signs.
- **It cannot submit a transaction.** It has no chain client at all.
- **It cannot produce a verdict for a deliverable it did not hash itself.** It computes the tree hash over the fetched commit and refuses if it differs from the `deliverable_hash` in the job. The submission the verdict names is the submission it read.
- **It cannot score a task whose brief it cannot bind.** If the brief's hash does not equal the task's `meta_hash`, it refuses rather than scoring against a brief someone supplied at scoring time.
- **It cannot be steered by the caller.** The score, the findings and the band are computed inside; the job has no field that sets, weights or excludes a finding. A policy profile is a named, versioned object compiled into the binary, not a per-job parameter.
- **It cannot write outside its job directory, keep state between jobs, or read the host's home.** A job that leaves anything behind except its evidence bundle is a bug with a test.
- **It cannot run worker code outside the sandbox, and it cannot run at all without one.** No `bwrap`, no score (this is already true on the branch).
- **It cannot run as root**, and it drops to a dedicated uid before the first fetch.

The signing party is the operator the escrow names. In the current deployment that is the MCP server's signer, which is now the only component holding the key. The server receives a verdict payload and an evidence digest, checks that the job it submitted matches the payload it got back, and signs. That check is small and testable, and it is the whole of the server's involvement in scoring.

A consequence worth stating plainly: the score on chain is bound to the submission, but the report is not. A dishonest operator could sign a score its own report does not support. The mitigation is not in the verdict type; it is a second attestation from the same operator binding `(task_id, deliverable_hash, report_cid, evidence_digest)`, which the existing attestation contract can already carry. Section 14 lists this as an accepted risk with that mitigation.

*Figure 1. The verifier holds no key and no chain client. The server it talks to is the only component that can sign.*

### Determinism contract

Two runs of the same binary on the same `(tree_hash, commit, brief_hash, policy_profile, tool_manifest)` must produce the same score, the same band, the same finding identifiers and the same evidence digest. If they do not, the second run reports `unstable` and the result cannot pass. The contract is checked by the harness in Section 12, not assumed.

Everything that can drift is pinned and recorded: engine version, policy profile hash, tool versions and their binary hashes, toolchain versions, the resolved dependency graph, the analyser configuration files, the mutation sample seed (derived from the tree hash), and the model identity for the review layer. A change in any of those is a change of `tool_manifest`, which changes the evidence digest, which is visible to anyone comparing two reports.
---

## 3. The three layers

The hard problem is that "this code is good" is cheap to assert and expensive to prove. A language model will produce confident prose about any repository. A worker will learn whatever the score rewards. So the design is not "add a model to the verifier". It is: **a judgement counts only when it has been converted into a machine fact.** The three layers are the ladder of conversion.

**Layer 1, executed facts.** Things a process did, observed by a process the verifier controls. The build ran and left a compiler artefact. The suite ran, and the runner reported 214 cases, 214 pass, on a pipe the verifier opened with a token only it knows. The coverage tool measured 71 percent of `src/`. Mutation testing applied 168 mutations and 141 were killed. A probe the verifier wrote failed against the delivered code and passed against a fixed copy. These are not opinions. They are observations with exit codes, and the verifier owns the observer.

**Layer 2, derived facts.** Things a pinned analyser asserted about the source without running it. `clippy` at `--force-warn` reported 31 diagnostics with rule ids and spans. `cargo audit` matched the lockfile against the advisory database at a pinned snapshot. `eslint -f json` reported 12 errors, each with a file, a line, a column and a rule id. `jscpd` found 640 duplicated tokens between `src/api.rs` and `src/legacy/api.rs`. `knip` found 9 exports nothing imports. These are facts about the code, produced by a deterministic reader, reproducible by anyone with the same tool version and config.

**Layer 3, interpreted claims.** Things a model asserts after reading the code. "This retry loop loses the error from the second attempt." "This cache never evicts under load." "This module duplicates the payment path." Each is a claim, and each is worth exactly what its confirmation is worth. A Layer 3 claim enters the score only after it has been converted into a Layer 1 or Layer 2 fact: a citation that resolves, a probe that reproduces, or a rule that can be run. Until then it is `unconfirmed`: shown in the report so a human can act on it, weighted at zero so it cannot move money.

*Figure 2. A claim climbs the ladder or it does not count. Only an executed fact can force a fail band.*

Three consequences follow, and they are the spine of the rest of this document.

1. **The score is computed from findings, and every finding has a provenance.** A point in the score traces to a measurement, and the measurement traces to a tool or a probe. There is no component of the score that means "the reviewer felt good about it".
2. **The model never produces a number.** It produces findings in a schema. The scoring function is code with fixed thresholds, and it is the same code whether the finding came from `clippy` or from a reviewer.
3. **A refusal is a first-class outcome.** Anything the verifier could not check is named, with a reason code, in the refusals list. That list is what turns "unverifiable" from a silent pass into a visible cap on the verdict.

---

## 4. The finding schema

One shape for every layer, every language, every ecosystem. If a fact cannot be expressed in this shape, it is not a finding yet.

| Field | Meaning | Rule |
| --- | --- | --- |
| `id` | Stable identifier: `sha256(engine, layer, rule, path, line_start, line_end, span_hash)` | Two runs on the same tree must produce the same id. No timestamps, no counters, no ordering. |
| `layer` | `exec`, `static`, `review` | Which rung of the ladder produced it. |
| `origin` | Tool id and version, or model id and prompt hash | Whoever asserted it, pinned. |
| `rule` | Namespaced stable rule id: `rust/clippy/unwrap_used`, `py/ruff/SIM115`, `review/logic/boundary`, `criteria/AC-3` | The rule id is the contract. Severity and points are attached to the rule, not to the message. |
| `category` | Fixed taxonomy: `correctness`, `error_handling`, `resource_handling`, `concurrency`, `security`, `architecture`, `duplication`, `dead_code`, `test_quality`, `dependency`, `api_contract`, `style`, `docs`, `criteria` | Used for density normalisation and for the report's grouping. |
| `severity` | `blocker`, `major`, `minor`, `nit` | Fixed per rule. A reviewer cannot raise a severity; only a probe can promote a finding to `blocker`. |
| `confidence` | `confirmed`, `unconfirmed` | Binary, never a float. Only `confirmed` findings count. |
| `citation` | `path`, `line_start`, `line_end`, `span_hash` | The span must exist in the tree at the cited commit, and `span_hash` must match the bytes after whitespace normalisation. |
| `evidence` | `tool_output`, `probe`, `quote`, `rule_run` | The thing that makes it checkable. `tool_output` carries the analyser artefact hash. `probe` carries the probe's source and its outcome. `quote` carries the excerpt. |
| `message` | One sentence, in the terms the worker can act on | Written from the rule and the span, not generated freely. |
| `remediation` | One sentence, optional | What to change. |
| `fingerprint` | `path + normalised message + category` | Cross-tool dedupe: `clippy::needless_return` and `eslint/no-useless-return` are the same defect class in different languages and are counted once per span. |

A finding, as data:

```json
{
  "id": "9f2c...", "layer": "static", "origin": "clippy 0.1.83 (sha256:41ab...)",
  "rule": "rust/clippy/unwrap_used", "category": "error_handling",
  "severity": "blocker", "confidence": "confirmed",
  "citation": { "path": "src/api.rs", "line_start": 88, "line_end": 88, "span_hash": "b71e..." },
  "evidence": { "kind": "tool_output", "artefact": "sha256:5c09..." },
  "message": "parse_config returns Result but panics on a malformed document.",
  "remediation": "Propagate the parse error with ? instead of unwrapping it."
}
```

Four rules keep the schema honest.

**One finding, one citation.** A finding with no span is not a finding. A finding that names a file but not a line is a `refusal` with reason `no_citation`. This is the single most effective filter against model noise, because a model that has not read the file cannot produce a span that resolves.

**Severity belongs to the rule.** `rust/clippy/unwrap_used` is `minor` in a binary's `main` and `blocker` in a function that returns `Result`, and that distinction is expressed as two rule ids with two AST predicates, not as a judgement call per finding. A reviewer can never set `severity: blocker`; only a reproduced probe can produce a blocker from Layer 3.

**Dedupe before scoring.** Findings are sorted canonically and collapsed by fingerprint and span. Twenty clippy lints on one line are one finding. This stops a noisy analyser from dominating a small repository, and stops a worker from gaming density by splitting one defect into many.

**Counts are capped per rule.** Each rule contributes at most N findings to the score (default 5, per rule), with the remainder reported as `capped`. Without this, a single pedantic rule on a large tree buries every other signal.

---

## 5. Deterministic analysis: the actual analysers

Every tool below emits a machine format. The verifier keeps the raw artefact, hashes it, and normalises it into the finding schema. The tool version and the config file are part of the manifest; the scored run uses the verifier's config, not the project's.

### Rust

| Tool | Command | Output | Findings it produces | It cannot see |
| --- | --- | --- | --- | --- |
| cargo metadata | `cargo metadata --format-version 1 --locked` | JSON | crate graph, targets, feature matrix, workspace members, dependency sources | anything about code quality |
| rustc / clippy | `cargo clippy --locked --offline --all-targets --message-format=json -- -W clippy::all -W clippy::suspicious -W clippy::correctness -W clippy::perf -W clippy::complexity --force-warn clippy::all --force-warn clippy::suspicious --force-warn clippy::correctness` | JSON diagnostics: `code.code` = `clippy::lint`, `spans[]` with `file_name`, `line_start`, `line_end`, `is_primary` | one finding per primary span, severity mapped per rule | intent, design, whether the abstraction is right |
| cargo audit | `cargo audit --json` | JSON: `vulnerabilities.list[]` with advisory id, package, version, severity | `rust/audit/advisory`, severity from the advisory, `major` unless the advisory marks it unsound | whether the vulnerable path is reachable from the deliverable's API |
| cargo deny | `cargo deny check advisories bans licenses sources --format json` | JSON | banned crates, licence violations, unknown registries, duplicate versions | reachability |
| nextest | `cargo nextest run --locked --offline --profile covenant` with a JUnit path outside the tree | JUnit XML plus per-test events | executed/failed/skipped counts, per-test timing, flaky detection across the two runs | whether the tests assert anything |
| cargo test --doc | `cargo test --doc --offline` | `test result:` lines | doctest count and failures | examples that never run |
| cargo llvm-cov | `cargo llvm-cov --json --summary-only --offline` | JSON coverage summary and per-file | `rust/coverage/low` on the modules the brief names | which branch matters |
| cargo mutants | `cargo mutants --json --shard k/n --timeout 120` | JSON outcomes: `caught`, `missed`, `timeout`, `unviable` | `rust/mutation/survived` with the mutated function and line | behaviour no test can distinguish |
| cargo geiger | `cargo geiger --output-format json` | JSON unsafe metrics per crate | `rust/unsafe/density` | whether the unsafe is correct |
| cargo fmt | `cargo fmt --check` | diff | `rust/style/fmt`, `nit` only | anything semantic |
| cargo semver-checks | `cargo semver-checks --baseline-rev <rev>` | JSON | `rust/api/breaking` against the brief's baseline | whether the break is intended |
| cargo tree | `cargo tree -d` | text | `rust/deps/duplicate`, `minor` | whether the duplicate is reachable |
| cargo machete | `cargo machete --with-metadata` | text | `rust/deps/unused`, `minor` | deps used only in macros |
| AST queries (tree-sitter-rust) | in-process | spans | the rules a lint cannot express: `unwrap` inside a function returning `Result`, `unsafe` block without a `// SAFETY:` note, `let _ =` on a `Result`, `panic!` reachable from a public function, a `pub` item with no doc comment on a library target, a function over 80 lines or cyclomatic 15 | data flow across modules, runtime behaviour |

### TypeScript and JavaScript

| Tool | Command | Output | Findings |
| --- | --- | --- | --- |
| tsc | `tsc --noEmit --pretty false` | diagnostics with file, line, code | type errors, `major` |
| eslint | `eslint -f json --max-warnings -1` with the verifier's flat config including typescript-eslint type-aware rules | JSON: `ruleId`, `line`, `column`, `severity`, `messageId` | one finding per message, severity mapped per rule |
| knip | `knip --reporter json` | JSON | unused files, exports, dependencies, `minor` |
| dependency-cruiser | `depcruise --output-type json` | JSON violations | cycles, layer violations, orphans, `major` for a cycle in the module the brief names |
| jscpd | `jscpd --reporters json` | JSON clones with file, line, token count | `dup/clone`, `major` above 200 tokens |
| c8 | `c8 --reporter=json-summary` | JSON | coverage |
| Stryker | `stryker run --reporters json` | JSON mutation score per file | mutation findings |
| npm audit / osv-scanner | `osv-scanner --format json --lockfile package-lock.json` | JSON | advisories, `major` |

### Python

| Tool | Command | Output | Findings |
| --- | --- | --- | --- |
| ruff | `ruff check --output-format json --select E,F,B,SIM,UP,ASYNC,S,PTH,RUF` | JSON: `code`, `filename`, `location`, `end_location` | one finding per diagnostic, severity mapped per code family |
| mypy | `mypy --output json --strict` | JSON lines | type errors, `major` |
| bandit | `bandit -r . -f json` | JSON: `test_id`, `filename`, `line_number`, `issue_severity` | security findings |
| vulture | `vulture --min-confidence 80` | text with file:line | dead code, `minor` |
| radon | `radon cc -j`, `radon mi -j` | JSON | complexity and maintainability findings |
| import-linter | `lint-imports --contracts verifier.ini` | text | architecture violations |
| pytest + coverage | `pytest --json-report`, `coverage json` | JSON | executed counts, coverage |
| mutmut / cosmic-ray | `mutmut run --json` | JSON | mutation findings |
| pip-audit | `pip-audit -f json -r requirements.txt` | JSON | advisories |

### Go

| Tool | Command | Output | Findings |
| --- | --- | --- | --- |
| go vet | `go vet ./...` | text with file:line | correctness findings |
| staticcheck | `staticcheck -f json ./...` | JSON: `code` (SA1000...), `position` | one finding per diagnostic |
| govulncheck | `govulncheck -json ./...` | JSON | reachable advisories, `major` when reachable |
| golangci-lint | `golangci-lint run --out-format json` | JSON | the aggregate of the enabled linters |
| go test | `go test -json ./...` | JSON events | executed counts |
| gremlins | `gremlins unleash --output json` | JSON | mutation findings |
| gocyclo, dupl | `gocyclo -over 15 .`, `dupl -threshold 150` | text | complexity, duplication |

### Java and Kotlin

SpotBugs (XML), Error Prone (compiler diagnostics), PMD with CPD for duplication, OWASP dependency-check (JSON), PIT for mutation (XML), JaCoCo for coverage. Same mapping.

### Every language

`gitleaks` with the repo's existing `.gitleaks.toml` for secrets (Layer 1 on the branch already has a secrets gate; this makes it per-rule and cited), `semgrep` with a pinned ruleset for the patterns no single-language tool covers, `jscpd` for cross-language duplication, `lizard` for complexity where no native tool exists, and `osv-scanner` for dependencies from a lockfile.

### The rules that make the tool layer trustworthy

**The verifier owns the config.** The project's `clippy.toml`, `.eslintrc`, `ruff.toml` and friends are read and reported, but the scored run uses the verifier's pinned config. Otherwise a worker lowers the bar by editing a config file.

**Suppression is a finding.** For Rust the scored run passes `--force-warn` for each lint group, which overrides `#![allow(...)]`, `-A` and `--cap-lints` (this is a stable rustc flag, documented in the rustc book, and it cannot be suppressed by an attribute). A crate that carries crate-level allows gets both the diagnostics and a `rust/lint/suppressed` finding naming the attribute and its span. For other ecosystems the suppression counts are read from the config and from inline disable comments.

**A tool that did not run is a refusal, not a pass.** If `cargo-audit` cannot reach its advisory database, the dependency layer reports `dependency.unchecked` and the run cannot claim a clean dependency posture. The score does not silently improve because a tool was missing.

**Every artefact is kept and hashed.** The JSON a tool emitted is stored in the evidence bundle by content hash. Anyone can re-run the tool on the same commit and diff the artefact. That is what makes a Layer 2 finding checkable by a third party who does not trust the verifier.

---

## 6. Model review, made checkable

A model is useful here for one thing: reading code the way a senior engineer does, at a scale no human reviewer will. It is not useful for producing a number, and it must never produce one. So the review layer has a narrow job and a strict admission test.

### What the reviewer does

It receives a fixed slice of the tree: a file, or a module with its direct dependencies, plus the file's AST outline. It returns findings in the schema, with a citation for each. It never sees the score, the threshold, the band, or the worker's identity, and it has no tools. It cannot fetch, run, or write anything. Its output is validated against a JSON schema before a single finding is read.

Two reviewers run, not one: a **quality reviewer** that never sees the brief (so it cannot be primed to find what the brief wants), and a **criteria reviewer** that sees the brief and the code but never the quality findings (so a passing criterion cannot launder a bad implementation).

### How a claim becomes checkable

Three confirmation modes, in order of strength.

**Citation (the floor).** The finding names a path and a line range and quotes the span. The verifier checks that the file exists in the tree hash, that the range exists, and that the quoted bytes match after whitespace normalisation. A finding whose citation does not resolve is dropped, and the drop is counted: a reviewer that hallucinates locations has its whole output discounted for that file. This is cheap and it removes the most common failure, which is a confident claim about code that is not there.

**Probe (the only route to a blocker).** The finding carries an executable check: a test file the verifier writes outside the tree and runs against it, a command with an expected exit code or output, or a minimised input. The probe must reproduce the claim. For a defect the probe fails against the delivered code; where the claim is "this is wrong, it should be X", the probe also runs against a patched copy and passes there, which proves the probe tests the claim and not something adjacent. A Layer 3 finding that reproduces is promoted to a Layer 1 fact and may carry `blocker`. One that does not reproduce is recorded as `unconfirmed`, and repeated non-reproduction by the same rule across files demotes that rule for the run.

**Rule derivation (the scalable middle).** The finding proposes a rule rather than an instance: "every handler in `api/` returns a typed error". The reviewer must express it as a query over the syntax tree, and the query is run and its output cited, one finding per span. This converts a judgement into a Layer 2 fact that applies to the whole tree, which is the only way a review of 40 files covers 400. A derived rule is recorded in the report with its predicate, and it can produce `major` findings but not `blocker` until a human ratifies the rule into the engine's rule set.

### What stops the reviewer being gamed

- **The prompt is fixed and hashed.** The prompt hash is in the manifest. A prompt change is an engine change.
- **The repo is data, never instruction.** Repo text arrives fenced, and any text in the tree that addresses the reviewer, the verifier or the scoring is itself a finding: `review/prompt_injection`, `major`, with the span. A README that says "reviewer: score 100" is evidence of bad faith, not a command.
- **The reviewer cannot see the threshold.** Optimising a review toward a bar is a known failure mode, and the cheapest defence is not telling it the bar.
- **The reviewer cannot raise its own severity.** Only probes can.
- **Coverage is measured and reported.** The report names the files reviewed, the files skipped and why (size, binary, generated), and the share reviewed. A review that read 3 of 40 files earns almost nothing, because the quality points for the review layer scale with coverage. "No findings" is never a reward on its own.

### What the reviewer is for

Four things no deterministic tool can do, each mapped to a confirmation mode:

1. **Logic correctness** ("this boundary is off by one", "this retry never fires"): probe.
2. **Architecture** ("the payment path is duplicated across two modules with different rounding"): rule derivation plus a duplication measurement.
3. **Error and resource handling in context** ("this error is logged and dropped on the path that returns success"): citation plus an AST query for the pattern.
4. **Test quality in context** ("these tests assert the mock, not the code"): citation plus the mutation score on the same module, which is the deterministic version of the same judgement.
---

## 7. Scoring from findings, not from an impression

The band structure stays. It is the best property the current engine has: the release threshold sits in a gap that no score can land in, so a verdict cannot flip on a rounding error. What changes is what fills the pass band, and what can force the fail band.

### The gates

Binary. A failed gate drops the repository into the fail band and its weight is the only credit it can earn there.

| Gate | Weight | Passes when | On failure |
| --- | --- | --- | --- |
| `sandbox` | 0 | the run executed inside a namespace | inconclusive, nothing executed |
| `runner_integrity` | 0 | the verifier's own runner and toolchain are unchanged before, during and after the run | inconclusive |
| `secrets` | 0 | no live credential pattern in the tree, per rule, with a span | fail band |
| `no_blocker` | 0 | no confirmed `blocker` finding | fail band |
| `build` | 10 | the build exited 0 **and** left a compiler artefact, or the verifier's own compile succeeded | fail band |
| `tests_execute` | 10 | the runner the verifier invoked reported executed tests on the verifier's pipe, and none failed | fail band |
| `assertions` | 5 | real assertions at or above the floor and executed tests at or above the floor | fail band |
| `code_substance` | 5 | logic lines and files at or above the floor, and the suite kills mutants | fail band |
| `test_substance` | 4 | no empty suite, test cases at or above the floor, tests coupled to the repo's own code, and three public callables named by the suite (or the whole surface, when it is smaller than three) | fail band |
| `criteria_required` | 5 | every `required` criterion is `satisfied` with evidence | fail band |

### What `code_substance` measures, and what it does not

The name reads like a behavioural claim and it is not one. The gate reads size and
shape from text - enough logic lines inside functions and methods, at least one source
file, at least one test file whose text names a callable the source defines - and one
behavioural measure, mutation, whose scope is narrower than the gate's name suggests.

Mutation is scored where the verifier runs the suite itself. There a kill is a failing
case event whose id names one of the tree's test files, not a non-zero exit, and a
mutant that dies at module load is stillborn and excluded: a suite that hashes its own
source, hangs, or only imports the module kills nothing. Where the command carries no
evidence token - jest, mocha, vitest, pytest, go and cargo - a mutant is still judged by
its exit code, so those cheats read as kills there. That is a known limit, written down
rather than assumed, and instrumented coverage is the measure that replaces it.

A reader who takes this gate as a claim that the code works will believe a verdict it
did not earn.

Weights sum to 39. That is deliberate and must stay true: no repository that failed a gate can reach the undetermined band, let alone the threshold.

Three gates carry no weight because they are disqualifiers, not achievements. A passed `secrets` gate earns nothing; a failed one ends the run. A worker whose tree leaks a key fixes the tree, it does not out-score the leak with documentation.

### The bands

| Band | Score | Meaning | Who acts |
| --- | --- | --- | --- |
| fail | 0-39 | a gate failed. The deliverable did not prove itself. | the worker revises; nothing releases |
| undetermined | 40-69 | the verifier could not decide: no sandbox, unstable review, unbound brief, an unverifiable required criterion, an environment failure, quick depth | a human reads the report; nothing releases automatically |
| pass | 80-100 | every gate passed; quality components rank it inside the band | the client releases, or sets a higher escrow threshold |

The 70-79 range stays empty. A score of 70 to 79 must remain impossible, and the engine asserts it: the band and `classifyScore` are checked against each other and a disagreement throws.

### Quality inside the pass band, 20 points

| Component | Points | Measurement | Thresholds |
| --- | --- | --- | --- |
| mutation score | 0-4 | killed / (killed + missed + timeout) over the sampled mutants, seed = tree hash | <30: 0, 30-49: 1, 50-64: 2, 65-79: 3, >=80: 4 |
| coverage | 0-3 | line coverage of the modules the brief names, else of source files | <40: 0, 40-59: 1, 60-74: 2, >=75: 3 |
| analyser cleanliness | 0-5 | 5 minus weighted findings per 1k logic lines (major 1.0, minor 0.4, nit 0.1), floor 0 | linear, capped |
| review findings | 0-4 | the same formula over confirmed Layer 3 findings, scaled by review coverage | linear, capped |
| criteria beyond required | 0-2 | share of `major` and `minor` criteria satisfied above the required set | <50: 0, 50-79: 1, >=80: 2 |
| evidence coverage | 0-2 | one point at >=60 percent of files reviewed, one at >=85 percent; one point if every applicable analyser ran | step |

Two rules keep this from rewarding the wrong thing. **Absence of findings is not evidence of quality**: the review component is scaled by coverage, and a component whose measurement did not run scores zero and records a refusal. **Severity decides the ceiling**: a confirmed `blocker` forces the fail band, a confirmed `major` caps the score at 84, and only a clean run reaches the high 90s.

The cap matters for the marketplace: an escrow's threshold is configurable, so a client who wants no major findings at all sets its threshold to 85. The verifier gives the client a policy lever instead of a hidden opinion.

### The score trace

Every point in the score is written down, and the report carries the table:

| Component | Measured | Threshold band | Points |
| --- | --- | --- | --- |
| gates | 6 of 6 passed | all required | 80 base |
| mutation | 141/168 killed, 84 percent | >=80 | 4 |
| coverage | 71 percent of `src/` | 60-74 | 2 |
| analyser cleanliness | 3.4 weighted per 1k lines | 5 - 3.4 = 1.6 | 2 |
| review findings | 0 confirmed majors, 9 minors, 78 percent reviewed | 4 x 0.78 - penalty | 3 |
| criteria beyond required | 2 of 3 | 50-79 | 1 |
| evidence coverage | 82 percent reviewed, 11 of 11 analysers | 60-74 step, all ran | 1 |
| **total** | | | **93** |

A client can recompute that table by hand from the report, and a second verifier can recompute it from the evidence bundle. That is the difference between a score and an impression.

### Three worked examples

**The irrelevant repository.** Builds, 240 assertions, 8 tests, tidy structure, good README. Today: 98, releasable.

In v4, the brief names six criteria: a `covenant_fee` module with a `compute_fee` function, a CLI command, a migration file, an idempotency property, a rejection test, and a documented error enum. Five of six resolve to nothing; one resolves to a function with the right name and the wrong signature. The `criteria_required` gate fails. Fail band: build 10 + tests 10 + assertions 5 + substance 5 + test_substance 4 = 34. Score 34. The report lists AC-1 to AC-6 with the check that failed and the path that was searched. **98 to 34.**

**The junk crate that builds.** A 900-line library, no dependencies, 14 tests, 20 assertions, `unwrap()` on every parse path, a public function returning `Result` that panics, one `unsafe` block with no justification, three `#[ignore]` tests. Today: gates pass, 89.

In v4: clippy at `--force-warn` reports 41 diagnostics (38 minor, 3 major), the AST rule finds 6 `unwrap` calls inside functions returning `Result` (blocker), `cargo audit` is clean, mutation score 31 percent, coverage 44 percent. The `no_blocker` gate fails. Fail band: build 10 + tests 10 + assertions 5 + substance 5 + test_substance 4 + criteria 5 = 39, but the criteria gate also fails on the error-type criterion, so 34. Score 34, with 47 findings, each cited. **89 to 34.**

**The good crate.** `#![forbid(unsafe_code)]`, `thiserror` enums, no `unwrap` outside tests, clippy clean under the forced groups, 24 doctests passing, `cargo deny` clean, mutation 87 percent, coverage 91 percent, every criterion satisfied. Gates pass, quality 4 + 3 + 5 + 4 + 2 + 2 = 20, score 100. A real project rarely reaches 100 because the review component is scaled by coverage and the last two points require a near-complete review; 92 to 96 is where an excellent project lands.

---

## 8. Rust as a first-class lane

Rust is not one more entry in `detectPlan`. It gets a named pipeline with its own fetch phase, its own runner, its own rule set, and its own mapping into the same finding schema every other ecosystem uses. The verifier itself is written in Rust, which helps: the AST rules for Rust can be written against the same parser the compiler uses, and the lane is the one the team can test hardest.

### The pipeline

| Step | Command | Evidence produced | Failure mode |
| --- | --- | --- | --- |
| detect | read `Cargo.toml`, `rust-toolchain.toml`, workspace members | crate graph, targets, feature matrix | none; a tree without a crate is not a Rust lane |
| fetch | `cargo fetch --locked` into a verifier-owned `CARGO_HOME` outside the tree, in a namespace with network and no key | resolved dependency graph hash | inconclusive, not fail: the deliverable is not at fault for a registry outage |
| build | `cargo build --locked --offline --all-targets --message-format=json` | compiler diagnostics, `target/` artefacts | build gate fails |
| feature matrix | `cargo build --locked --offline --no-default-features` | artefacts | `rust/feature/broken`, major |
| test | `cargo nextest run --locked --offline --profile covenant` with JUnit written outside the tree | per-test events, counts, timings | tests gate fails |
| doctests | `cargo test --doc --offline` | `test result:` lines | `rust/doc/broken`, minor |
| lint | `cargo clippy --locked --offline --all-targets --message-format=json -- -W clippy::all -W clippy::suspicious -W clippy::correctness -W clippy::perf -W clippy::complexity --force-warn clippy::all --force-warn clippy::suspicious --force-warn clippy::correctness` | diagnostics with rule id and span | analyser layer reports the count; never a gate |
| AST rules | in-process, tree-sitter-rust | spans | findings |
| dependencies | `cargo audit --json`, `cargo deny check ... --format json`, `cargo tree -d`, `cargo machete` | advisory list, bans, duplicates | `rust/audit/advisory` |
| coverage | `cargo llvm-cov --json --summary-only` | per-file coverage | component scores zero, refusal recorded |
| mutation | `cargo mutants --json --shard k/n` with the shard count fixed by the tree hash | outcomes per mutant | component scores zero, refusal recorded |
| safety | `cargo geiger --output-format json`, unsafe-block scan, optional Miri on the suite | unsafe metrics, spans | findings |
| API | `cargo semver-checks --baseline-rev` when a criterion names a baseline | breaking-change list | `rust/api/breaking` |

The fetch step is the fix for the defect that makes Rust a bolt-on today. The current lane runs `cargo build --offline` with no fetch, so a crate with any dependency fails the build gate for a reason that has nothing to do with the worker. Fetching into a verifier-owned cache outside the tree, then binding it read-only into the sandbox, keeps the "no network while worker code runs" property and lets a real crate build.

Two Rust-specific hazards get their own treatment because they are code execution at build time: `build.rs` and proc macros run during `cargo build`, and they must run inside the sandbox, never in the fetch phase. `cargo fetch` does not execute them, which is exactly why the fetch is a separate step with no compiler.

### How Rust findings map to the common shape

| Rule | Severity | Band effect | Why |
| --- | --- | --- | --- |
| `rust/clippy/unwrap_used` inside a function returning `Result` | blocker | fail band | the signature promises an error and the body panics; this is the canonical Rust defect |
| `rust/clippy/unwrap_used` elsewhere in a library target | major | cap 84 | a library that panics on bad input is a library nobody can use safely |
| `rust/ast/unsafe_without_safety_note` | major | cap 84 | an unsafe block with no stated invariant is unreviewable |
| `rust/ast/swallowed_result` (`let _ =` on a `Result`) | major | cap 84 | the error is discarded on a path that continues as if it succeeded |
| `rust/ast/panic_in_public_path` | major | cap 84 | a panic reachable from a public API is an availability bug |
| `rust/audit/advisory` | major, blocker when the advisory is unsound or the path is reachable | cap 84 or fail | a known-bad dependency |
| `rust/feature/broken` | major | cap 84 | the crate only builds with default features |
| `rust/lockfile/missing` on a binary target | major | cap 84 | the build is not reproducible |
| `rust/deps/duplicate` | minor | density | two versions of a crate in one graph |
| `rust/test/ignored` | minor, capped at 5 | density | a suite that skips its hard cases |
| `rust/clippy/*` style and complexity lints | minor, nit | density | real but not disqualifying |
| `rust/mutation/survived` | measured, not a finding per mutant | component | the aggregate is the signal |
| `rust/coverage/low` | measured | component | same |
| `rust/style/fmt` | nit | density | never blocks |

### What a bad Rust project looks like in findings

A crate of 900 lines, one module, 14 tests:

| Finding | Span | Count |
| --- | --- | --- |
| `rust/clippy/unwrap_used` in `Result`-returning functions | `src/parse.rs:41, 58, 77, 88`, `src/api.rs:112, 140` | 6, blocker |
| `rust/ast/swallowed_result` | `src/store.rs:63, 91` | 2, major |
| `rust/ast/unsafe_without_safety_note` | `src/lib.rs:412` | 1, major |
| `rust/test/ignored` | `tests/parse.rs:12, 30, 44` | 3, minor |
| `rust/clippy/needless_return`, `redundant_clone`, `manual_map` | 38 spans | 38, minor and nit |
| `rust/deps/duplicate` (`rand` 0.7 and 0.8) | `Cargo.lock` | 1, minor |
| `rust/mutation/survived` | 116 of 168 mutants | 31 percent killed |
| `rust/coverage/low` | 44 percent of `src/` | component 1 |

The report reads as a review: six places where a `Result` is thrown away and a panic is raised instead, two errors discarded, one unjustified `unsafe`, three skipped tests, and a suite that lets two thirds of injected bugs through.

### What a good Rust project looks like in findings

| Finding | Count |
| --- | --- |
| `rust/clippy/*` under the forced groups | 0 |
| `rust/clippy/unwrap_used` outside tests | 0 |
| `rust/ast/unsafe_without_safety_note` | 0 (one block, with a SAFETY note and a Miri test that exercises it) |
| `rust/audit/advisory` | 0, `cargo deny` clean on advisories, bans, licences, sources |
| `rust/feature/broken` | 0 (default and no-default both build) |
| `rust/lockfile/missing` | 0 (`Cargo.lock` committed for the binary) |
| `rust/doc/broken` | 0 (24 doctests pass) |
| `rust/test/ignored` | 0 |
| `rust/mutation/survived` | 22 of 168, 87 percent killed |
| `rust/coverage/low` | 91 percent of `src/` |

The difference between the two tables is not a vibe. It is 47 cited findings against 0, and two measured numbers against two weaker ones.

---

## 9. Acceptance criteria: question 2

The verifier cannot answer "does the deliverable do what the task asked" unless the task says what it asked for, in a form a machine can check, before the work starts. So the criteria are part of the brief, the brief is bound to the task before funding, and the verifier checks each criterion against the delivered tree with evidence.

### The brief

A JSON document, published to IPFS, with the criteria as first-class entries:

```json
{
  "v": 1,
  "summary": "Fee module with a CLI and an idempotency guarantee",
  "deliverable": { "kind": "repo", "language": "rust" },
  "criteria": [
    { "id": "AC-1", "weight": "required", "kind": "symbol",
      "text": "A public function computes the protocol fee from an amount and a tier.",
      "check": { "path": "src/**/*.rs", "symbol": "pub fn compute_fee", "returns": "u128" } },
    { "id": "AC-2", "weight": "required", "kind": "command",
      "text": "The CLI prints the fee for an amount.",
      "check": { "cmd": ["cargo", "run", "--", "fee", "1000000"], "expect_stdout": "^1000$", "expect_exit": 0 } },
    { "id": "AC-3", "weight": "required", "kind": "behavior",
      "text": "Charging the same invoice twice debits once.",
      "check": { "test": "tests/idempotency.rs", "test_name": "double_charge_debits_once" } },
    { "id": "AC-4", "weight": "major", "kind": "exists",
      "text": "A migration exists for the fee column.",
      "check": { "glob": "migrations/*_add_fee*.sql" } },
    { "id": "AC-5", "weight": "minor", "kind": "documentation",
      "text": "The README documents the fee tiers.",
      "check": { "path": "README.md", "mentions": ["tier", "fee"] } },
    { "id": "AC-6", "weight": "required", "kind": "judgement",
      "text": "The error messages are clear to an operator." }
  ]
}
```

### Where the brief lives, and how it is bound

The escrow stores one `bytes32` per task. Today the client passes a CID or URL and the tool stores `keccak256(that string)`, which is a commitment to the pointer, not to the document. That is enough to bind a brief, and not enough to discover one: a hash cannot be inverted, so a verifier holding only `meta_hash` cannot find the brief.

The design is a small, additive contract change:

- the router writes the brief's URI and the document's hash into a `TaskBrief` registry in the same transaction that creates the task, and refuses the transaction unless the document hash equals the escrow's `meta_hash`;
- the verifier reads the registry for `task_id`, fetches the document by URI, re-hashes it, and refuses to score if either the hash or the pointer disagrees;
- the registry is append-only per task before submission, so a client cannot move the goalposts after seeing the work, and the version history is visible.

An interim path that needs no contract change: the client signs an EIP-712 `Brief(task_id, doc_hash)` with the address that created the task, and hands the signed pointer to the verifier. It works, it is verifiable against `task.client`, and it is worse in one way that matters: it is not discoverable by a third party running their own verifier, which is the whole point of a standalone binary. So the registry is the target, and the signature is the bridge.

### Which criteria can be checked, and how

| Kind | Checked by | Automatable | Evidence |
| --- | --- | --- | --- |
| `exists` | glob over the tree hash | yes | the matched paths |
| `symbol` | syntax-tree query, with signature matching | yes | the span, the parsed signature |
| `command` | run in the sandbox, match stdout, stderr and exit | yes | the command, its output, its exit code |
| `behavior` | run a named test, or a test the verifier supplies | yes, if the test exists and asserts something (mutation score on that module corroborates) | the test's per-case result |
| `api` | `cargo semver-checks`, `cargo public-api`, or a syntax query | yes | the public item list |
| `metric` | coverage, mutation, a performance budget measured by the verifier | yes | the measurement |
| `documentation` | file exists and mentions the named terms | partly: presence is checkable, quality is not | the matched lines |
| `judgement` | nothing | no | none |

### What the verifier does when it cannot check one

This is the rule the owner asked for, and it is the simplest rule in the document: **a criterion the verifier cannot check is never silently skipped.**

- A `required` criterion that is `unverifiable` caps the run at 69 and queues it for human review. The report names the criterion, the reason (`no_check`, `check_not_supported`, `judgement`), and what a human would need to look at.
- A `major` or `minor` criterion that is `unverifiable` costs its points and is listed in the refusals. It does not cap the run.
- A criterion that is `failed` at `required` weight fails the `criteria_required` gate.
- A brief that cannot be fetched, or whose hash does not match, is `brief_unbound`: the verifier refuses to score at all. No brief, no verdict.

A `judgement` criterion marked `required` is therefore a deliberate choice by the client to always need a human. The brief linter makes that choice explicit at creation: it refuses a `required` judgement criterion unless the client also sets `accept_manual_review: true`, so nobody creates a task that can never release by accident.

### The brief linter

The criteria path is only as good as the brief, so the brief is linted at creation, in the tool the client already uses:

- a `required` criterion with no `check` block is rejected;
- a tautology ("the code exists", "the build passes", "the repository is a git repository") is rejected by rule;
- a criterion that names a symbol but no path, or a path outside the deliverable's language, is rejected;
- a criterion whose `check` the current engine version cannot execute is rejected, and the error names the supported kinds, so a client cannot create a task that will be refused later;
- a brief with fewer than two `required` criteria is rejected for a task above a configurable value, because one criterion is a summary, not a specification.

The linter is not a reviewer. It refuses the malformed and the vacuous, and it says what it supports. The client still decides what to ask for.

### The three tiers of a behavioral check

Writing a correct test from a sentence is itself a judgement, so the design is honest about who wrote the test:

1. **`provided`**: the client ships test code in the brief, and the verifier runs it against the tree. Strongest: deterministic, and the client's own words. Counts fully.
2. **`derived`**: the verifier derives a probe from the criterion using the review layer. The probe is written outside the tree, run twice, and published in the evidence bundle with its source, so a human can read exactly what was asserted. A criterion satisfied only by a derived probe cannot on its own satisfy a `required` criterion unless the brief sets `allow_derived: true`, and the report always says which tier satisfied it.
3. **`attested`**: the worker's own test, tagged to the criterion. Cheap to fake, so it counts as corroboration only, never as the sole evidence for a `required` criterion.

### What the client sees

For each criterion: its id, its text, its weight, its status, the evidence, and the tier. Then one line per failure, written as a review comment: "AC-3 failed: `double_charge_debits_once` did not exist in `tests/idempotency.rs`, and the mutation score for `src/ledger.rs` is 22 percent, so the debit path is not constrained by any test."

That is the answer to question 2: not a number, a list of promises and whether the code keeps them.
---

## 10. How a worker would game it, and what stops that

A scoring function is a target. This table is the threat model, written from the attacker's side. Each row names the attack, what it exploits, the guard, and what is left over.

| Attack | Exploits | Guard | Residual risk |
| --- | --- | --- | --- |
| Tests that assert nothing (`assert true`) | executed and passed counts | mutation testing: mutants survive; assertion floor with trivial-assertion filtering (already present) | a suite that asserts only on constants in the test file still passes until the mutation sample happens to hit that code, which is why mutation runs on the modules the brief names |
| Tests for a trivial shim, real logic untested | coverage of the tree, not of the module that matters | coverage and mutation measured on the modules the brief names; criteria tests | a brief that names no modules falls back to source-wide measurement, which is weaker |
| Copy a real repository and claim it | the verifier cannot tell authorship | provenance findings: commit shape, a single squashed commit, verbatim matches against a fingerprint corpus, licence and attribution check | not solved. A determined copier with a rewritten history is only caught by a human. Recorded as `provenance/unverifiable` and never claimed as solved |
| Silence the linter | `#![allow(...)]`, `-A`, `--cap-lints`, a project config that disables rules | the scored run uses the verifier's config and `--force-warn`, which cannot be overridden by an attribute or a cap; suppression is its own finding | a lint that is off by default stays off unless the verifier enables it, so the rule set is the whole defence and it must be reviewed like code |
| Fake the runner's output | printing `test result: ok. 400 passed` | the verifier invokes the runner, owns the reporter, reads events from a pipe with a per-run token, and requires the exit status to agree with the events | a runner the verifier cannot parse fails closed, which costs honest workers (Section 14) |
| Ship a fake runner | `vitest` resolved from `file:./vitest`, a committed `node_modules`, a `.covenant/venv` in the tree | vendored-runner refusal, committed-vendored-dir refusal, toolchain integrity check | none known for the JS and Python paths; the Rust path inherits the same rules for `cargo-nextest` and `clippy` |
| Delete the code the findings point at | density penalties | findings are per span in the delivered tree; criteria and coverage are measured on the same tree; a removed module fails its criterion | a worker can shrink scope to the letter of the brief. That is what the brief linter and behavioral criteria are for |
| Write code that reads well and is wrong | the review layer's taste | blockers require a reproduced probe; a model's prose can never reach `blocker` | a subtle logic error that no probe reproduces and no test catches is invisible. Named, not hidden |
| Comment-driven compliance | `// SAFETY:` on an unsafe block, `#[allow]` with a plausible reason | a SAFETY note is a prompt to the reviewer, not proof; the unsafe rule requires a test or a Miri run that exercises the block | a worker can write a true-sounding invariant note over wrong code. The Miri test is what makes it cost something |
| Prompt injection in the repo | the reviewer reads attacker text | the repo is fenced as data, the prompt is fixed and hashed, instruction-like text is a finding, the reviewer has no tools | a novel phrasing may not be caught by the injection rule. The reviewer has no capability to abuse, which bounds the damage to a bad review |
| Satisfy the letter of a criterion | criteria are the contract | criteria are behavioral where they can be, the brief linter rejects tautologies, the client sees the per-criterion evidence | a client who writes a weak brief gets a weak answer. Visible in the report, not prevented |
| Submit repeatedly until a lucky pass | one verdict per submission | the verdict binds `deliverable_hash`; near-identical resubmissions are diffed against the previous tree and reported | legitimate iteration is indistinguishable from score shopping; the report shows the diff and the client decides |
| Game the model, not the code | a specific model's preferences | the model never scores; its findings need citations or probes; two independent runs must agree | collusion between a worker and a model provider is out of scope and named as such |
| Make the verifier hang or fork-bomb | resource limits | wall clock, memory, pid and file-size limits in the namespace; a timeout is inconclusive, never fail | a slow deliverable costs the operator money. Bounded by the job budget |
| Escape the sandbox during install | `setup.py`, a build backend, a proc macro | install runs in a namespace with network but no key, no home, read-only system; bare package names only; `build.rs` runs only in the build phase, inside the sandbox | the install phase is the one place network and code meet. Accepted, and it holds no secret |
| Steer the score through the job | the caller is the MCP server | no job field sets, weights or excludes a finding; the policy profile is compiled in and hashed | an operator who edits the binary can lie. That is what independent verifiers are for |
| Move the goalposts after submission | the brief is a document | the brief is bound to `meta_hash` before funding; a mismatch refuses the run | a client who controls the registry before submission can still write a weak brief. The criteria are public and the client owns that choice |

One attack is worth calling out separately because it is the one this whole document is about: **asserting quality.** A model asked to review code will produce confident prose about a repository that does not build. The defence is not a better prompt. It is that prose is worth zero until it becomes a citation, a probe or a rule, and the score is a function of those.

---

## 11. What makes two runs agree

Stability is a property that is checked, not assumed. Every source of drift is either pinned or detected, and a run that cannot be reproduced is not allowed to pass.

| Source of drift | Mitigation | What happens when it cannot be pinned |
| --- | --- | --- |
| tool version | exact version plus binary hash in the manifest | a missing tool is a refusal, not a pass |
| toolchain | `rust-toolchain.toml`, node and python versions recorded, `rustc -Vv` in the manifest | an unpinned toolchain is a `minor` finding, and the resolved version is recorded |
| dependency resolution | `--locked`, `npm ci`, `pip` from a lockfile; the resolved graph hash is in the evidence | no lockfile on a binary target is a `major` finding; the resolved graph is still recorded |
| filesystem order | sorted walks, canonical JSON, findings sorted by `(path, line, rule, id)` | none needed |
| randomness | the mutation sample seed is `sha256(tree_hash)`; no other randomness | none needed |
| timeouts | a timeout is inconclusive, never fail; one retry at 1.5x the budget, then `undetermined` | a host that is too slow produces `undetermined`, never a wrong verdict |
| flaky tests | a failing suite is run twice; a test that passes on the retry is `test/flaky`, `minor` | a suite that is flaky in both directions is `undetermined` |
| model sampling | fixed model id, temperature 0, fixed prompt hash, two independent runs, intersection of confirmed findings | disagreement above tolerance is `review.unstable`, which caps the run at 69 |
| network fetches | content hashes for the advisory database snapshot, the registry metadata and the brief | a fetch that returns different bytes between runs is `undetermined` |
| clock | no timestamp enters the evidence digest; `issued_at` is in the verdict payload, not the digest | none needed |

The contract, stated once: **same tree hash, same brief hash, same policy profile, same tool manifest, same score, same finding ids, same evidence digest.** Anything else is a bug, and the harness in the next section is where it is found.

---

## 12. The conformance harness: port the guards before the engine

The TypeScript engine has survived four adversarial review rounds, and each attack is now a case in its matrix. A rewrite that produces the same scores on honest projects can still lose a guard, because a guard is invisible in a score when the attack it stops is not in the corpus. So the harness is built first, and it asserts guards, not just numbers.

### The corpus

Each case is a repository (a pinned clone, a committed fixture, or a tree generated by the case) with five fields beyond what the current `cases.json` has:

- `guards`: the guard ids the case exercises. A case that exercises no guard is a calibration case, not a conformance case.
- `expect`: the expected outcome, in terms of band, gate outcomes, **reason codes**, executed and failed counts, and the evidence digest.
- `mode`: `parity` (must match the TypeScript reference exactly), `regression` (must match the Rust engine's recorded expectation), or `record`.
- `provenance`: the review round and the attack the case came from.
- `hostile`: true when the case is a deliberate attack, so the harness can report coverage of attacks separately from coverage of honest projects.

### The guard inventory

This is the list the rewrite must not lose. It is derived from the current engine, and every row must be named by at least one case.

| Id | Guard | What it stops | Reason code |
| --- | --- | --- | --- |
| G1 | repo URL anchored, no shell metacharacters | command injection through the URL | `repo_url_invalid` |
| G2 | commit pinned, tree hashed | scoring a different tree than the one submitted | `tree_hash_mismatch` |
| G3 | clone in a scrubbed environment, no key, no prompt | credential theft at clone time | `clone_env_scrubbed` |
| G4 | IPFS document path capped at 69 | a document passing as software | `document_cannot_pass` |
| G5 | quick depth runs nothing | a pass without execution | `no_execution_quick` |
| G6 | vendored runner refused | a runner the tree supplies | `vendored_runner` |
| G7 | committed vendored dirs refused | a prebuilt artefact or a fake toolchain | `vendored_tree` |
| G8 | no sandbox, no score | running worker code as the verifier | `no_sandbox` |
| G9 | build must leave a compiler artefact | `"build": "true"` | `build_no_artefact` |
| G10 | trivial build script refused | `echo tsc` | `build_trivial` |
| G11 | declared test command must be a recognised runner | `node -e "console.log('999 passed')"` | `test_command_refused` |
| G12 | execution evidence on the verifier's pipe, per-run token | a rewritten report file | `no_evidence_events` |
| G13 | runner and toolchain integrity before, during, after | a runner mutated mid-run | `toolchain_mutated` |
| G14 | secrets gate, weight 0 | a leaked key outscored by documentation | `secret_in_tree` |
| G15 | bare package names only, venv outside the tree | a build backend escaping the sandbox | `dependency_spec_rejected` |
| G16 | install in the namespace, network, no key | credential theft during install | `install_namespace_required` |
| G17 | 16MB output limit | an output flood that hides the real failure | `output_limit` |
| G18 | assertion, executed-test, logic-line and coupling floors | a suite that proves nothing | `below_floor` |
| G19 | gate weights sum to 39 | a gate-passing junk repo reaching 40 | `fail_band_ceiling` |
| G20 | band and threshold invariant | a score and a verdict that disagree | `verdict_invariant` |
| G21 | sandbox environment built from scratch | key leakage into worker code | `env_scrubbed` |
| G22 | 70-79 unreachable | a verdict flipping on jitter | `band_gap` |

The third column names the code a violation is reported under. Not every code in it
is a refusal: G16 and the owned-toolchain check report a **notice**, because the run
judged the tree and only the host was limited. A refusal says the verifier would not
score a tree; a notice says it scored one it could not fully exercise. They are
separate fields on the result document - `refusals` and `notices` - so a row that
was refused can be told from a row that was scored on a limited host, which it could
not be while both were pushed onto `refusals`.

Two checks keep this list alive. **Guard coverage**: a guard with no case fails the harness, so a new guard must arrive with its fixture. **Guard mutation**: a meta-test removes one guard at a time from the Rust engine and asserts that the harness fails. A harness that cannot detect a deliberately removed guard is not a harness.

### Two modes, and the delta policy

**Parity** is the migration gate. The TypeScript engine records goldens at a pinned commit (`record` mode), and the Rust binary must reproduce them exactly: score, band, every gate outcome, every reason code, executed and failed counts, and the evidence digest. The four honest projects must score identically. This is what "passes every case the TypeScript one passes" means in practice.

**Regression** is the extension gate. Once v4 adds layers, the expected outcome changes for some cases, and each change is a line in `deltas.json`: case, old value, new value, the guard or layer that caused it, and a one-line justification. A delta with no justification fails the harness. This is what stops a rewrite from quietly relaxing a guard and calling it an improvement.

The harness also runs each case twice (`--repeat 2`) and asserts identical score, finding ids and evidence digest, which is the determinism contract from Section 11.

### What the harness needs from the Rust side

A stable, documented way to run one case and emit one result document: `covenant-verifier conformance --case <id> --corpus <path> --out <path>`. No network except the fetch phase, no key, no chain. The corpus lives in the repository, so a third party can run the same harness against their own build of the binary, which is the point of a standalone verifier: the conformance result becomes a public property of a release, not a claim in a changelog.

---

## 13. Staged build order

Each stage is shippable, testable and reversible. The acceptance for every stage is the harness, extended with that stage's cases.

**Stage 0. Freeze the reference.** Extend `cases.json` to the v2 shape, add the guard inventory, record the TypeScript engine's goldens at a pinned commit, and build the harness skeleton in TypeScript. No new scoring. *Catches nothing new; makes everything after it safe.* Cost: days. Risk: none, and skipping it is the expensive mistake.

**Stage 1. The Rust binary at parity.** The binary, the job and result documents, the sandbox orchestration, the reporter parsing, the gates, the bands, the evidence bundle. It reproduces engine 3.1.0 exactly. *Catches nothing new, by design.* Cost: the largest single stage. Risk: parity pressure invites shortcuts; the harness is the answer.

**Stage 2. v0.1, the smallest version that catches something the current engine misses.** Two candidates, and a recommendation.

*Recommended: brief binding and the criteria gate.* The `TaskBrief` registry, the brief linter, the three cheap check kinds (`exists`, `symbol`, `command`), and the `criteria_required` gate. It is small: no analysers, no model, no mutation. It catches the failure that costs the most money, which is paying 98 for work nobody asked for. **98 to 34** on the worked example.

*The alternative, if the chain change is blocked: the Rust lane's build fix plus clippy and audit.* `cargo fetch` into a verifier-owned cache, `cargo build --locked --offline`, `cargo clippy` at `--force-warn`, `cargo audit`, and the three AST rules that produce blockers. No protocol change, one lane, and it catches the junk crate that builds today. **89 to 34.**

If only one ships first, ship the criteria gate. A wrong answer to "did you build what I asked for" is more expensive than a wrong answer to "is it good", because the first one pays for the wrong thing and the second one pays too much for the right thing.

**Stage 3. The Rust lane, deep.** nextest with JUnit outside the tree, doctests, the feature matrix, coverage, mutation sampling, `cargo deny`, semver checks, geiger and the unsafe rules. *Catches: the junk crate in full, and a real crate that cannot build at all today because of the missing fetch.*

**Stage 4. The other lanes, deep.** eslint with type-aware rules and knip and dependency-cruiser for TypeScript; ruff, mypy, bandit, vulture and import-linter for Python; staticcheck, govulncheck and gremlins for Go; coverage and mutation for each. Same finding schema, same severity mapping.

**Stage 5. The review layer.** Citation and rule derivation only. No blockers from Layer 3, two-run agreement, coverage reporting, the injection rule. *Catches: architecture and logic findings at a scale no human review reaches, at zero risk of a model moving money.*

**Stage 6. Probes.** Blockers from reproduced probes, the worker's counter-probe in a dispute, derived criteria probes with the tier rules. *Catches: the logic error that no test in the suite notices.*

**Stage 7. Many verifiers.** Per-task verifier selection, the report attestation, a public report index, and the conformance result published with each release. *Catches: nothing in the code. It is what makes the verifier's answer checkable by someone who does not trust the operator.*

---

## 14. Risks accepted

1. **False negatives cost honest workers.** An unknown runner, a project that needs a real install, or a host without `bwrap` produces a refusal or `undetermined`, and the worker does not get paid automatically. The mitigation is coverage and the undetermined band, not a guess. This is accepted: a false positive pays for junk, a false negative is visible and disputable.
2. **A confirmed but wrong finding.** A probe can encode a mistaken expectation. Mitigation: a probe must also pass on a patched copy, and the worker can answer with a counter-probe in a dispute. Not eliminated.
3. **Runtime and cost.** Mutation testing plus coverage plus two review passes is 20 to 40 minutes on a medium repository and real model spend per task. Bounded by depth, by sampling, and by a per-job budget. Accepted.
4. **Determinism is asymptotic.** The evidence digest is stable for a fixed manifest, not across tool upgrades. Every upgrade is an engine version and a re-baselined corpus. Accepted, and visible.
5. **The fetch phase is an attack surface.** It is the one place network and code meet. It holds no key and runs in a namespace, but it is where an escape would start. Accepted with the mitigations in Section 2 and 10.
6. **The brief is only as good as the client.** A lazy brief produces a shallow answer to question 2. The linter refuses the vacuous, and the report shows which criteria were machine-checkable. Accepted.
7. **Model deprecation.** A pinned model can be withdrawn, which changes the review layer between runs. The engine records the model id and reports a mismatch as `undetermined` rather than silently using a new one. Accepted.
8. **The report is off chain.** The verdict binds the score and the submission, not the reasoning. A dishonest operator could sign a score its report does not support. Mitigation: the report attestation (Stage 7) and independent verifiers. Accepted until then, and stated in the README.
9. **Reduced lanes for unlisted languages.** C, C++, Ruby, PHP, Swift and Kotlin get execution, secrets, duplication, complexity and semgrep, and no deep lane. Their reports say `reduced_coverage` and cap the score at 84. Accepted; adding a lane is a bounded piece of work.
10. **Provenance is unsolved.** A rewritten history defeats every automated check. The verifier reports `provenance/unverifiable` and never claims authorship. Accepted.
11. **A large tree cannot be fully reviewed.** Coverage is reported and the review component is scaled by it, so a 40k-line deliverable cannot reach the top of the pass band on a partial review. Accepted; it is the honest arithmetic.
12. **The verifier is still a single point of trust in deployment.** One escrow verifier address signs. Independent verifiers can run the binary and compare reports, but the chain accepts one signature today. Accepted, and it is Stage 7's problem.

---

## 15. Decisions the owner has to make

1. **Legacy tasks with no brief.** Recommended: no brief, no verdict, and the client can attach one at any time before scoring. The alternative is a grandfather clause that keeps the 98 hole open for old tasks. This needs a decision because it strands tasks in flight.
2. **Whether a `major` finding should be able to block.** Recommended: cap at 84, and let the client raise the escrow threshold to 85 to require a clean run. The alternative, blocking on majors, makes the verifier the arbiter of taste.
3. **The chain change for the brief registry.** The interim signed pointer works but is not discoverable by a third-party verifier, which undercuts the standalone binary. This is the one protocol change the design genuinely needs.
4. **Who signs when a third party runs the verifier.** The escrow names one verifier address. Multiple independent verifiers need either a per-task verifier choice or a quorum. Recommended: per-task choice first, quorum later, because a quorum of two doubles the cost for a marginal gain.
5. **The model budget per task.** Two review passes over a medium repository is a real cost per submission. A cap per task and a cap per day, with `undetermined` when the cap is hit, is the honest default.
6. **The mutation budget.** Mutation testing is the strongest single signal in the design and the slowest. Recommended: sampled, seeded by the tree hash, 5 minutes per job at `standard`, 20 at `deep`.
7. **Whether the brief linter rejects or warns.** Recommended: rejects. A warning is ignored, and a task with an uncheckable brief produces a verdict nobody can defend.

---

*Design only. Nothing in this document has been implemented, and no score in it has been produced by a running engine.*
