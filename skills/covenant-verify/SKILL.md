---
name: covenant-verify
description: |
  Universal project verification skill for COVENANT protocol.
  Gates, then signals: a deliverable that fails a gate cannot be paid, and one
  that clears them is ranked and signed into an on-chain verdict.
  Use when verifying a worker's submitted deliverable.
---

# COVENANT Verify Skill — Production Verification

Verification for COVENANT protocol tasks: binary gates, weighted signals, a
verdict the escrow releases money against.

## Usage

```
/covenant-verify <github-url> [--depth quick|standard|deep] [--requirements "task requirements"]
```

## How a deliverable is scored

The pipeline is the engine in `mcp/src/lib/verify.ts`, the same one the MCP's
`corven_verify` tool and the background auto-verifier run. It has two layers.

### Gates (binary, disqualifying)

The deliverable must:

- build (its declared build or compile step exits 0)
- run a declared test command that executes at least one test
- pass every executed test
- carry real assertions (12 or more, trivial `assert(true)` filtered out)
- contain real logic (60+ logic lines across at least two source files)
- have tests that touch the repository's own code (at least half the test files)
- carry no live credential (AWS keys, private-key blocks, provider tokens,
  committed `.env` files); a finding names the file and line, never the value

Failing any gate puts the deliverable in the fail band, whatever the rest of the
tree looks like. Nothing averages a missing test suite or a leaked key away.

### Signals (weighted, capped, pass band only)

A deliverable that cleared every gate is ranked inside the 80-100 band on
executed work (test and assertion volume) plus structure, documentation,
security and hygiene, the soft signals capped at 20 points together.

## Scoring and verdict

| Score | Band | What happens |
|---|---|---|
| 0 to 39 | fail | a gate failed; the deliverable did not prove itself |
| 40 to 69 | undetermined | the verifier could not decide (quick depth, infrastructure); a human looks, nothing releases |
| 80 to 100 | pass | every gate passed; signals rank it inside the band |

The release threshold is 70 (`VERDICT_THRESHOLD`, mirroring the escrow's
`verificationThreshold`). A gate-cleared deliverable scores from 80 and a
gate-failed one at most 39, so the band and the threshold cannot disagree: there
is no score between 70 and 79 to argue about.

The report carries the engine version, the SHA-256 of the deliverable tree, every
command the run executed with its exit code and output, the findings by file and
line, and an evidence hash over all of it. A verdict is the EIP-712 signature the
escrow's verifier address puts over `(taskId, worker, deliverableHash, score,
nonce, issuedAt)`; without that key the run stops at `not_submitted`.

## Output

```json
{
  "score": 96,
  "band": "pass",
  "verdict": "pass",
  "gates": [{ "id": "build", "passed": true, "detail": "npm run build -> exit 0" }],
  "signals": [{ "id": "test_volume", "points": 4.9, "max": 6, "detail": "134 executed tests" }],
  "deliverableHash": "<sha256 of the tree>",
  "evidenceHash": "<sha256 over gates, signals, metrics and the tree hash>",
  "commands": [{ "step": "test", "command": "npm test", "exitCode": 0, "output": "..." }],
  "secretFindings": [],
  "recommendations": ["..."]
}
```

`npm run calibrate` scores a labelled corpus (four real projects, eleven junk
fixtures) and fails when a bad case scores above 39, a good case below 80, or the
margin drops under 30.

## Examples

### Quick verification
```
/covenant-verify https://github.com/worker/project --depth quick
```

### Deep verification with requirements
```
/covenant-verify https://github.com/worker/project --depth deep --requirements "Solidity smart contract with reentrancy guards, 90% test coverage"
```

### Smart contract verification
```
/covenant-verify https://github.com/worker/token-contract --depth deep --requirements "ERC-20 token with governance, no reentrancy vulnerabilities"
```

## Output

```json
{
  "score": 85,
  "verdict": "pass",
  "stage1": { "passed": true, "score": 90, "checks": [...] },
  "stage2": { "passed": true, "score": 85, "checks": [...] },
  "stage3": { "passed": true, "score": 80, "checks": [...] },
  "summary": "Score: 85/100 (3/3 stages passed)...",
  "recommendations": ["..."],
  "evidenceHash": "abc123...",
  "reportCid": "Qm...",
  "repoUrl": "https://github.com/worker/project",
  "timestamp": 1234567890
}
```

## Integration with COVENANT

After verification passes:
1. Client calls `corven_task({ action: 'verify', taskId: 1, success: true })`
2. Worker gets paid
3. Attestation recorded on-chain via CovenantAttestation

After verification fails:
1. Client calls `corven_task({ action: 'verify', taskId: 1, success: false })`
2. Worker can request revision via `corven_revision({ action: 'request', taskId: 1 })`
3. Or client files dispute via `corven_task({ action: 'dispute', taskId: 1 })`
