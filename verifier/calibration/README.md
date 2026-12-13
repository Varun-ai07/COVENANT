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
| `readme-only` | bad | a plan in a README and nothing else |
| `empty-repo` | bad | a licence file and no code |
| `four-empty-test-files` | bad | four test files, each a single comment |
| `assert-true` | bad | a suite that runs and passes, asserting only `true` |
| `builds-no-logic` | bad | builds, three tests pass, nothing to review |
| `copied-tests-no-code` | bad | another project's tests without the module they import |
| `does-not-build` | bad | passing tests, failing build step |
| `self-referential-tests` | bad | real assertions about literals, never touching `src/` |

## Why the gates are what they are

The gates are the decision. Signals only rank a repository that already cleared
them, which is why a repository with no test suite cannot buy its way over the
release threshold with documentation and structure points.
