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
| `thin-coverage` | bad | forty exported functions, and a suite of eight tests and twenty-four real assertions that names two of them. Nothing about it is empty or trivial, so the assertion floor, the test-case floor, the coupling check and the mutation sample all pass; the thirty-eight functions no test names are the defect |
| `small-library` | good | one module, five exported functions, six tests and twenty-one real assertions, every public callable named by the suite. The small end, and the case a coverage fraction refuses for being small |
| `public-surface-thin-internals` | good | four exported functions over thirty private helpers. The suite names all four and exercises the helpers through them: four of four things the package offers, against a tree-wide count that weighs the thirty helpers too |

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

## Why test_substance counts the public surface

`test_substance` asks whether the suite is a suite. It used to answer that with
three questions, none of which was about the deliverable: are the files empty, are
there three test cases, do half the test files touch the repository's own code. A
tree with forty exported functions and a suite of eight tests and twenty-four real
assertions, all about two of them, passed all three. That is `thin-coverage`, and
it passed every gate.

The obvious repair is a floor on the fraction the tree-wide count produces. It
cannot be that, because that fraction is not the surface. Measured with the
counting loop exactly as it stands at main, before the change:

| tree | stated fraction | what the denominator actually counted |
|---|---|---|
| `duration-lite` | 3 of 5 | the two "callables" no test names are `if` and `for` |
| `monorepo` | 6 of 80 | forty exports per package, three named |
| `go-skip` | 0 of 0 | Go's `func` is not one of the shapes the name list reads |
| `engine-rs` | 3 of 3 | Rust's `fn` is not either, in a file of hundreds |
| `express` | 100 of 141 | `switch` counted as a callable, and so did every file under `examples/` |
| `itsdangerous` | 32 of 43 | `__init__` and `__str__` counted as API |

Two engines print this line, and they do not print the same thing: the TypeScript
engine states the fraction (`drawn from 2 of 40 callables the suite exercises`),
the Rust engine states the kill count alone. That disagreement is its own defect and
is not repaired here. What matters for this decision is that neither number is a
measure of the deliverable.

So a threshold on that number would be a threshold on a count of keywords, private
helpers and demo code, and in Go and Rust it would read zero and divide by nothing.
Two things had to change before a floor meant anything: the denominator had to be
the public surface, and the numerator had to be read in each ecosystem's own export
shape. Both are what this release adds: `test_substance` now states
`2 of 40 public callables named by the suite` in its own detail. With the shipped
rules the cloned good cases read go-cmp 47 of 75, itsdangerous 47 of 54 and express
66 of 76, all far above the floor; go-cmp's internal packages are excluded, which is
Go's own rule for what a module offers.

The rule is not a fraction, and that is the decision this section exists to record.
A fraction refuses `monorepo`, a good case whose two packages name three of forty
exports each: any floor above eight percent refuses a tree the corpus calls
legitimate. It also refuses `public-surface-thin-internals`, where the deliverable
offers four things and the suite proves all four, and it puts this repository
itself at 53 percent, one untested export away from a refusal. A fraction is a size
threshold wearing a ratio, which is the defect the substance floor was rewritten to
remove.

The rule is `exercised >= min(3, total)`: a suite must name three public callables,
or every one of them when the package offers fewer than three. It is the reasoning
`EXECUTED_TEST_FLOOR` already uses, one is an accident and three is a suite,
applied to the surface instead of to the test file. `thin-coverage` names two of
forty and is refused; `small-library` names five of five and passes;
`public-surface-thin-internals` names four of four and passes; `monorepo` names
three of forty per package and passes, which is the line the corpus already drew
and this rule keeps.

What it still misses, written down rather than bought with a rule that refuses
honest small work:

- **A large surface with thin coverage.** A hundred-function package with three
  named callables passes. Only a fraction refuses that, and a fraction costs every
  small library and `monorepo`, so the cost is paid on purpose.
- **Names rather than executions.** The numerator is a word match against the test
  text with comment lines dropped. A name in a string literal counts, and a suite
  that names three exports without asserting anything about them satisfies this
  clause, though the assertion floor and the mutation sample are what catch that.
- **A surface read only where the suite imports.** When the tree has an import
  graph, only the files a test imports by resolved path are counted, so a suite that
  names an export without importing its file counts toward neither the total nor the
  exercised number, and a large package whose tests import one module reads as a
  small surface. Conservative rather than dangerous, and a different failure from a
  hundred-function package with three tested functions.
- **Languages whose export shape is not read.** Ruby, PHP, C, Java, Kotlin and C#
  have no shape in the counter, so their surface reads as zero and the clause is
  inert rather than refusing. Inert is the safe failure for a gate: it can pass a
  thin suite, never refuse an honest one.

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
- **A large public surface with thin coverage.** `test_substance` requires three
  public callables named, or the whole surface when it is smaller than three. A
  package of a hundred functions with three tested ones passes; refusing that needs
  the fraction this gate deliberately does not use.
- **A determined forger with the verifier's own toolchain.** Everything here raises
  the cost of faking a deliverable; nothing here makes it impossible.
