# Proof: does the loop actually work?

Green unit tests are not proof. This harness runs the product the way a user
would: a real local chain, the repo's own deploy script, real ETH moving, and
every number read back from the chain instead of from a log line.

```
npm run prove
```

It builds the packages, then runs five sections. Each section gets its own
freshly started Hardhat node and its own deployment of all ten V5 contracts, so
one section cannot mask another. The run exits non-zero if any section fails.

```
[1/5] full happy path
  PASS  both agents registered with stake
        expected=2 active agents, 0.01 ETH each
        actual=client active=true stake=0.01 ETH, worker active=true stake=0.01 ETH
  ...
```

Every assertion prints what was expected and what actually happened. A product
defect fails the line and the section; nothing is skipped.

## Sections and what they assert

| Section | Asserts |
|---|---|
| 1. full happy path | Agents register with stake; a funded task holds the ETH; submit moves the task to Submitted; the real verifier in `mcp/` returns a score; the escrow refuses a release on the client's signature alone; the verifier's verdict is submitted and clears the threshold; the client's signature then completes the task; escrow and `totalEscrowed` return to zero; the client paid exactly escrow + stake and the worker received exactly escrow minus its own stake (gas separated); `TaskCreated`/`TaskFunded`/`TaskSubmitted`/`TaskCompleted` are emitted; worker and client reputation move. |
| 2. failure paths | The verifier does not pass a repository with no code and keeps it below the 70 gate; a below-threshold verdict is recorded but does not count as passing and the escrow refuses to release on it; escrow holds the money; a late submission reverts; the deadline refund returns the full amount and releases the accounting; `settleDispute` settles with only the dispute stakes present, debits escrow and `totalEscrowed`, reaches status 8 Settled, returns the stakes, pays the client from the escrow, strands nothing, and refuses a second payout; a verdict recorded below the pass line releases nothing even when the bar it was recorded against was 70, and a fresh verdict at 85 releases and pays; a verified worker can claim the escrow after the deadline, once; a worker-less create refuses value and is funded by `fundTask`; a self-dealing completion leaves reputation untouched; the owner can never withdraw escrowed funds or staked agent funds. |
| 3. MCP over stdio | The server lists its tools; `corven_agent` reads a registered agent from the chain; `corven_match find` discovers it; `corven_task create` writes a task; `corven_task get` reads it back; a failed call is reported as `isError: true`. |
| 4. CLI | `agent register` writes the agent; `agent get` prints the values the contract holds; `task get` labels Funded and Completed tasks correctly and prints the right amount; `task create` accepts a date deadline and locks the ETH it promised; `leaderboard` lists registered agents; `stats` counts them. |
| 5. Python SDK | The SDK imports, connects, decodes a V5 agent record, reads the agent count, decodes a task record, and registers an agent. |

### Beyond the five sections: `npm run prove:tools`

37 further live checks on the tool and SDK surface, in `proof/tools-live.mjs`.
It is not a section of this runner because it expects a node that is already up
and deployed to, rather than starting its own: run `npx hardhat node` in
`contracts/`, `npx hardhat run scripts/deploy-v5.cjs --network localhost`, then
`npm run prove:tools`. The 56 above stay the number this runner prints.

Section 5 needs `web3` and `eth-account` (`pip install web3 eth-account`). A
missing install is a failed check with the install command in the message, not
a skip.

## Deployment wiring the harness has to do

`CovenantEscrow` is fail-closed until a verifier is set, and `CovenantIdentity`
only accepts reputation writes from its `reputationAuthority`. The repo's
`contracts/scripts/deploy-v5.cjs` sets neither (only `contracts/scripts/e2e-thesis.cjs`
does), so the runner calls `setVerifier` and `setReputationAuthority` after the
deploy. Without them every release reverts `NoPassingVerdict` and every
reputation write is swallowed as `ReputationUpdateSkipped`.

## Requirements

- Node 20+ and `npm install` at the repo root.
- Contracts compiled (`npm run prove` checks and tells you how if not).
- Port 8545 free. The harness refuses to start on top of an existing node
  rather than testing against unknown state.
- Network access for section 1 and 2, which run the real verifier and clone
  public repositories.

## Notes

- `npm run prove` builds `cli/dist` and `mcp/dist` first, because sections 3 and
  4 drive the built packages.
- The deploy script rewrites `contracts/v5/deployed-addresses.json`; the harness
  restores the file afterwards. The addresses a section uses come from the
  deploy output for that run, not from the file.
- Hardhat's development mnemonic is used. Everything is local test ETH. The
  harness never touches a public network.
- `proof/` is plain ESM run by node, so it is excluded from the ESLint config
  that covers the TypeScript packages.
