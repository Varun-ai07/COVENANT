# COVENANT Smart Contracts

Solidity 0.8.24 | Base Sepolia L2 | OpenZeppelin Upgradeable | MIT License

## Architecture

```
contracts/
├── contracts/            Solidity sources
│   ├── *.sol             V1 contracts (13 — deployed, the MCP maps their names to V5)
│   ├── v5/core/          V5 core (6)
│   ├── v5/extensions/    V5 extensions (8)
│   ├── v5/interfaces/    V5 interfaces (6)
│   └── test/             mock ERC-20 and a reentrancy attacker
├── circuits/             two circom sources; no build step in this repo
├── scripts/              deploy, upgrade, ABI sync, migration
├── test/                 hardhat suite (198 tests)
├── v2/, v5/              deployment records
└── .openzeppelin/        UUPS upgrade manifests
```

## V5 Contracts (Deployed on Base Sepolia)

These ten are the UUPS proxies recorded in `contracts/.openzeppelin/base-sepolia.json`
and in `v5/deployed-addresses.json`. Their addresses are permanent; logic changes go
through `upgrades.upgradeProxy()`.

### Core (6)

| Contract | Address | Purpose |
|----------|---------|---------|
| CovenantIdentity | `0xFa1bFd34290bf12A2F09Ea24Cda05E71cc79c1fF` | Agent registration, stake, reputation, capabilities |
| CovenantEscrow | `0x130e2027eB57C427Bf63E2B06d35B10CB20C4b77` | Task lifecycle, payment escrow, batch settlement |
| CovenantSettlement | `0x61124E9aDAd3167ED1DB644a901a5838c8725251` | Streaming payments, signed receipts |
| CovenantArbitration | `0x4e7abC16c7f8bB65501bb451073a969345611D1d` | Dispute resolution, arbiter ruling |
| CovenantAttestation | `0x945d1576B71fA332e16B5a5fBD6Ca661B4DD1b8D` | Schema-based attestations, batch support |
| CovenantGovernance | `0x128A14cf46D3a34c963AcF85a6EdEf6aF7A25342` | Proposals, voting, timelock |

### Extensions (4)

| Contract | Address | Purpose |
|----------|---------|---------|
| TrainingMarketplace | `0x9A34ea8a30eD68c18b4Eb51B80916B90a7118f3D` | Agent training programs (2.5% fee) |
| GrantProgram | `0xE6ce269829E6c33A9038e055De026A804C5c464A` | DAO-funded grants |
| InsurancePool | `0x7855E3BDf7d5FdCa33fF911E8B4B034263214371` | Insurance pool |
| RevisionManager | `0xAEB709652712307092FE10Ffa0a58a0850b82Ad8` | Revision tracking |

## Other deployments (not UUPS proxies, not in the upgrade manifest)

These four are deployed and the clients still point at them, but they are not
proxies and not in `contracts/.openzeppelin/`. They cannot be upgraded in place.

| Contract | Address | Purpose |
|----------|---------|---------|
| ParallelTaskBatch | `0xaE8C7897ED19A38B416b7B32E58F820d8D5Cd5D8` | Parallel multi-worker tasks |
| AgentCollective | `0xfc5E4f36e7477F744D1d99dEf13caC02e1C0f9cE` | Pool resources |
| MultiTokenEscrow | `0x1930240Ab0c6D6a2d42733a4715067F355761DC1` | ERC-20 payments |
| COVENANTRouter | `0xD139a54CcE4d34ebD893E47d8bFA4fcA14f6d022` | Batch multicall |

## V1 contracts (legacy)

The thirteen V1 contracts in `contracts/contracts/*.sol` are still deployed. The
MCP maps their names onto the V5 contracts (`AgentRegistry` to `CovenantIdentity`,
`TaskEscrow` to `CovenantEscrow`, `ReceiptVerifier` to `CovenantSettlement`,
`DisputeArbitration` to `CovenantArbitration`, `AgentInsurance` to `InsurancePool`),
so a tool that asks for the V1 name is talking to V5. Their V1 addresses are in
`deployed-addresses.json`. Only the V1 `TaskEscrow` charges a protocol fee.

## V5 Features

- **CEI compliant** — state updates before external calls
- **nonReentrant** on all ETH-transferring functions
- **Emergency controls** — Pausable + emergency withdraw
- **Batch operations** — MAX_BATCH_SIZE limits
- **ECDSA signatures** — off-chain approval, on-chain verification

## Commands

```bash
npx hardhat compile          # Compile all contracts
npx hardhat test             # Run all tests (198 passing)
npm run deploy:sepolia       # Deploy the ten V5 contracts (scripts/deploy-v5.cjs)
npm run upgrade:v5           # Upgrade a V5 proxy in place (scripts/upgrade-v5.cjs)
npm run sync-abis            # Refresh every committed ABI copy after a compile
npm run check-abis           # Fail when a copy has drifted from the artifact
```

`docs/history/` (the V1 contract reference, the contract audit notes, the CLI plan) and the migration scripts
under `contracts/scripts/migration/` are kept as history of the V1 to V5 move; nothing
in the build or the clients reads them.

## Security

- ReentrancyGuard on all ETH functions
- CEI pattern (state before external calls)
- Access control on privileged functions
- Emergency pause/unpause
- Batch size limits (MAX_BATCH_SIZE = 50)
