# Security Policy

## Supported versions

The protocol contracts and the published npm packages move together: a fix ships
to all of them at once. Only the current 3.1.x line is supported.

| Version | Supported |
|---------|-----------|
| 3.1.x   | yes |
| < 3.1   | no |

## Reporting a vulnerability

Report privately through GitHub: open the **Security** tab on
[Varun-ai07/COVENANT](https://github.com/Varun-ai07/COVENANT) and choose
**Report a vulnerability**. That opens a private advisory only the maintainers
can see.

Please do not open a public issue for anything that could be exploited on Base
Sepolia before a fix is out.

Include what you can:

- the contract address and chain, or the package and version
- what an attacker gains, and what they have to control to get it
- the smallest reproduction you have (a transaction hash, a failing call, a test)

You can expect an acknowledgement within a few days. If the report is accepted we
will tell you the fix and the deployment that carries it, and credit you in the
advisory unless you ask us not to.

## Scope

In scope: the Solidity contracts in `contracts/contracts/`, the MCP server, the
CLI and both SDKs, and the verifier that scores a deliverable
(`mcp/src/lib/verify.ts`).

Out of scope: the Base Sepolia testnet itself, third-party dependencies (report
those upstream), and anything that needs the deployer key we hold.

## Known design limits

These are documented on purpose rather than reported as findings:

- Every V5 proxy is owned by a single EOA with no timelock. Moving ownership to a
  Safe behind a `TimelockController` is written up, not executed, in
  `scripts/security/ownership-transfer-runbook.md`.
- The verifier proves that work was executed, not that it is correct. What it
  cannot tell apart is listed in `verifier/calibration/README.md`.
