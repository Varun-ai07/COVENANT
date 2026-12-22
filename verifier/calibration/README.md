# Verifier calibration corpus

A labelled corpus and a runner that proves the verifier still tells junk from real
work. `npm run calibrate` scores every case and fails the command when the
contract breaks, so this is a test, not a report.

```
npm run build && node verifier/calibration/run.mjs            # table + contract
node verifier/calibration/run.mjs --repeat 2                  # determinism
node verifier/calibration/run.mjs --only covenant --json      # one case, machine readable
```

## The contract

| rule | value |
|---|---|
| every bad case | `<= 39` (fail band) |
| every good case | `>= 80` (pass band) |
| worst good minus best bad | `>= 30` |

## Cases

Good cases are real projects, cloned at a pinned commit. Bad cases are fixtures
committed under `fixtures/`, each a complete repository.

| case | label | what it is |
|---|---|---|
| `covenant` | good | the protocol's own working tree (this branch): TypeScript monorepo, hardhat contracts, vitest suites in three workspaces. Scored in place because the branch is not pushed; the public tip `d3c08f9` predates the suites and is not a good case. |
| `go-cmp` | good | Google's comparison library, Go, table-driven in-package tests |
| `itsdangerous` | good | Pallets' signing library, Python, pytest suite |
| `express` | good | Express, JavaScript, mocha suite |
| `duration-lite` | good | a small, complete library: one 39-line module, eight tests, nineteen assertions. The small end of the range - the shape a scoped deliverable takes |
| `monorepo` | good | two npm workspaces, each with a real module and a passing suite, run through the root test script. The shape a mutation sample refused when it picked code no test names |
| `go-skip` | good | a real Go module: seven passing tests and one that calls `t.Skip`, which must not count as executed |
| `readme-only` | bad | a plan in a README and nothing else |
| `empty-repo` | bad | a licence file and no code |
| `four-empty-test-files` | bad | four test files, each a single comment |
| `assert-true` | bad | a suite that runs and passes, asserting only `true` |
| `builds-no-logic` | bad | builds, three tests pass, nothing to review |
| `copied-tests-no-code` | bad | another project's tests without the module they import |
| `does-not-build` | bad | passing tests, failing build step |
| `failing-tests` | bad | builds, real logic and a real suite, one assertion fails |
| `planted-secret` | bad | a working project with a live AWS key and a private key committed in `src/` |
| `fake-test-output` | bad | real logic, and a test command that prints a suite it never ran |
| `self-referential-tests` | bad | real assertions about literals, never touching `src/` |
| `hollow-coupled` | bad | a twenty-one-line function body of constants that returns its argument, called by the suite |
| `unused-import` | bad | `self-referential-tests` plus an import of `src/` that nothing calls |

## Why the gates are what they are

The gates are the decision. Signals only rank a repository that already cleared
them, which is why a repository with no test suite cannot buy its way over the
release threshold with documentation and structure points.

The secrets gate carries no weight at all. A leaked credential is not a quality
deduction: it earns no credit, and failing it forces the fail band whatever the
rest of the tree looks like. Before 3.1.0 a live AWS key cost two points off a
three-point signal, which left a leaking repository at 96 and still releasable.
`planted-secret` is the case that holds that line.

## Why the substance floor counts function bodies

`code_substance` asks whether there is logic to review. It used to answer that by
counting every non-comment source line and demanding 60, which measured size: a
60-line file of exported constants cleared it with nothing to review, and a
39-line module that parses durations failed it with eight passing tests and
nineteen real assertions. `duration-lite` is the case that holds the small end,
and `builds-no-logic` is the case that holds the other: eight source lines, no
function body, still refused.

A sample is only evidence if it lands on code the suite is about. The first four
mutable lines in a tree are not that: a package of forty one-line exports has
thirty-seven that no test asserts, and every mutant there survives, which is how
`monorepo` went from pass to fail. So a callable whose name a test file mentions
is preferred, the definition line itself is a candidate (a one-line arrow has no
separate body), and the whole tree is used only when no callable is named at all.

A body of lines is still text, so the gate does not stop there. For trees under
200 callable lines it mutates statements inside callable bodies and runs the
project's own test command against the mutated copy: a suite that only imports
the module, or asserts around a body that computes nothing, lets every mutant
live. `hollow-coupled` and `unused-import` are those two shapes, and the gate
reports the kill count it saw (`mutation: 2/4 mutants killed`) rather than a
regex match. Cost: four suite runs on a small tree, ten seconds per mutant that
hangs, and a 60-second ceiling for the whole sample.

## What this verifier still cannot tell apart

Written down on purpose. A verifier that names its blind spots is easier to trust
than one that scores 100 and says nothing.

- **A suite copied from the same repository.** Its relative imports still resolve,
  so coupling passes even when the code it was written against is gone.
- **Tests that assert on constants defined in the test file** but import one real
  module so the coupling check sees a hit.
- **A build script that exits 0 without compiling anything** (`"build": "true"`).
  The build gate proves an exit code, not that a compiler ran.
- **Code that is real but wrong.** Every gate asks whether work was executed, not
  whether the work is correct. Correctness is what the client's own review is for.
- **Python projects that only work when installed.** pytest runs with `src/` on
  `sys.path` rather than installing the package (installing would execute the
  deliverable's build backend outside the sandbox), so a project that needs a real
  install fails the test gate.
- **TypeScript with no build script at all.** There is no compile step to prove, so
  it fails the build gate even when its suite runs.
- **Test count from `node --test`.** Node counts each test file as a unit when the
  file declares no tests, so the executed count can be inflated by empty files.
  The assertion floor and the empty-file ratio are what catch that, not the count.
- **A suite whose summary the parser does not recognise.** Executed tests are read
  from a runner summary, and the reading is matched by family, so a project that
  runs its own harness and prints something like "3 passing" without being mocha
  counts as zero executed and fails the gate. That is deliberate: the gate refuses
  when it cannot see execution rather than guessing, because the alternative is
  paying a worker for a suite that never ran, and a false negative is visible to
  the client while a false positive is not. The cost is that an honest worker on
  an unknown runner is refused. The fix belongs in coverage, not in the gate: parse
  the summaries that can be parsed exactly (`node --test` TAP, vitest, jest,
  pytest), have the report name the runner it recognised and the summary line it
  counted so a client can see why a suite scored zero, and add a good case to this
  corpus that is an npm project with a real suite and a non-mocha summary.
- **A determined forger with the verifier's own toolchain.** Everything here raises
  the cost of faking a deliverable; nothing here makes it impossible.
