# Circom sources

`CapabilityProof.circom` and `ReputationProof.circom` are the circuit sources for
the two Groth16 verifiers the protocol deploys:

| circuit | verifier contract | ABI copy |
|---|---|---|
| `CapabilityProof.circom` | `Groth16VerifierCapability` | `mcp/src/abis/Groth16VerifierCapability.json` |
| `ReputationProof.circom` | `Groth16VerifierReputation` | `mcp/src/abis/Groth16VerifierReputation.json` |

**There is no build step for these in this repository.** No script compiles them,
no dependency list carries `circom` or `snarkjs`, and the `.zkey` / `.r1cs` /
`.wasm` artifacts are not committed (`.gitattributes` marks them generated). The
verifiers were deployed from a build done outside the repo, so the files here are
the reference source, not something the test suite or the deploy scripts touch.

To rebuild a verifier you need `circom` and `snarkjs` yourself: compile the
circuit, run a trusted setup, then deploy a verifier generated from the resulting
`.zkey`. Replacing a deployed verifier means deploying a new one and pointing
`CapabilityVerifier` / `ReputationVerifier` at it; the old one keeps verifying the
proofs it was built for.

Nothing in CI compiles or checks these files. If the circuits should be part of
the build, that is a decision to make deliberately: it adds a toolchain to CI and
pins a proving key that has to be stored somewhere.
