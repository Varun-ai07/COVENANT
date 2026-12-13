# History

Working documents kept because they record decisions, not because anything reads
them. No script, test, CI job or package imports these files.

| file | what it was |
|---|---|
| `contracts-v1-reference.md` | The per-contract reference for the V1 contracts, written while they were the live surface. The V5 contracts replaced them; the V1 sources are still in `contracts/contracts/`. |
| `contract-fixes-audit.md` | A line-by-line audit of the contracts produced during the V5 hardening pass, with the fixes it proposed. |
| `cli-plan.md` | The design plan for the CLI before it was built. `cli/README.md` is the current documentation. |

They lived at `contracts/contracts.md`, `contracts/contract_fixes_mimo.md` and
`cli/COVENANT_CLI_plan.md` until they were moved here, so the top of each package
holds only what the package ships.
