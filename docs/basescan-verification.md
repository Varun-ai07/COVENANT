# Basescan verification record

Status: **all 26 verified**. Thirteen implementations and thirteen ERC1967 proxies are verified
on sepolia.basescan.org as of 20 Dec 2026. Etherscan reads every proxy as a proxy and points it
at the implementation recorded in its slot, so the source of each proxy and of the code it
delegates to is readable from the explorer.

Every implementation below was compiled with solc 0.8.24+commit.e11b9ed9, optimizer enabled,
runs 1, viaIR on. The proxies were compiled by `@openzeppelin/upgrades-core` 1.46.0 from
OpenZeppelin Contracts 5.3.0 with solc 0.8.29+commit.ab55807c, optimizer runs 200, EVM version
paris: that is the bundled artifact the plugin deploys, and it is byte-identical to the code on
chain (`sha256` of the 170-byte runtime `faa502a62176c491…`).

| contract | proxy | implementation (current slot) | impl bytes | impl verified | proxy verified |
| --- | --- | --- | --- | --- | --- |
| CovenantIdentity | `0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf` | `0x943137008098a372887D1f2aeAfDBFBADE96050c` | 9676 | yes | yes |
| CovenantEscrow | `0x1764F36fe6b1181e168A8691E5fc2048Fa634B61` | `0xA242d5151307c9a70Ac1699E34C35Bde771c332f` | 15960 | yes | yes |
| CovenantSettlement | `0x2950207C766D32aA17dA32072E21b8Dbb7C7f7aD` | `0x90BF83feE36fF8A3500E8Ec2244324D6c2bFB53b` | 9843 | yes | yes |
| CovenantArbitration | `0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e` | `0x8d8e3488058F83c0B43AF3D543797d1C3De392Bf` | 13170 | yes | yes |
| CovenantAttestation | `0xc05735483E687FeAa55A4969bd92bEEC29339921` | `0x5b59159AfFd4c3e5572cffF9aA97a5616C6bae69` | 6587 | yes | yes |
| CovenantGovernance | `0x6Fd03a63dF7534a65e0Fddf8854B5460152506F2` | `0xc70aadFc6E3477397560F2b6B065E1A90EE64a50` | 8303 | yes | yes |
| TrainingMarketplace | `0xBA38Ee1b7132aC7A5F120F9c0D0b7316bCB0D988` | `0xdf8E6F61169C8345c129635d844898005424ff9A` | 5697 | yes | yes |
| GrantProgram | `0xC3fA6e58D951Bb170E124009B3b6513468DC87de` | `0x5ae956b3307E52aA14A07391C53D4A03f8d3fC74` | 5547 | yes | yes |
| InsurancePool | `0x3D574639C9e45D4C72048E7955131B5af158b6d3` | `0xf0b24f7D06b9426b5b3CCb1e41D39e308F50C820` | 5901 | yes | yes |
| RevisionManager | `0xb7c4b001C082d1cedbD93aF41F3d3B8687E52FBE` | `0xb928F249546fF8733fA14C19396Ea557F64E1470` | 6041 | yes | yes |
| MultiTokenEscrow | `0x4E513ca07639eB97196cBd68bca2C2d779938473` | `0x739939fC586c6b59803EE1A34d1842E189D73c44` | 5883 | yes | yes |
| ParallelTaskBatch | `0x24C038325e00A0A4b3798C5cC42fB0b24899ffA1` | `0xC9531Ba4C51ff239Aa2c8b69f46847B007bDAD8A` | 8367 | yes | yes |
| AgentCollective | `0x2F23aC943379C48D9195c0168B7d5f229a2aCEC4` | `0x583Da333F15F30E1Bd283AcE12Cb6cAC7a25984D` | 6828 | yes | yes |

Explorer: `https://sepolia.basescan.org/address/<address>#code` for any address above.

## Two things worth knowing before re-running this

**The proxies cannot be verified with `hardhat verify` in this repo.** The project compiles with
solc 0.8.24, optimizer runs 1, viaIR; the proxy that `hardhat-upgrades` deploys is a prebuilt
artifact from `upgrades-core` (OpenZeppelin Contracts 5.3.0, solc 0.8.29, runs 200, paris).
Compiling the same source with the project's settings gives 163 bytes of runtime, not the 170
deployed, so the explorer would reject it as a bytecode mismatch. The proxies were submitted as
Standard-Json-Input built from the OpenZeppelin 5.3.0 sources with the settings above, straight
to `module=contract&action=verifysourcecode` on the Etherscan V2 API.

**Constructor arguments are the ones from the creation transaction, not the current state.** Each
proxy was deployed as `ERC1967Proxy(implementation, initCalldata)`. The arguments were recovered
by stripping the 1040-byte creation code off the creation transaction's input and decoding
`(address, bytes)` from the remainder. The implementation in those arguments is the one the proxy
was born with; for CovenantArbitration that is `0xDF094F902C966B678F32C13495B4CE5c72731a90`, not
the current `0x8d8e3488058F83c0B43AF3D543797d1C3De392Bf`, because the arbitration proxy has been
upgraded twice since. Read the implementation slot first
(`0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`) for every proxy and
compare it with the table above; a mismatch means the explorer is describing a proxy whose
implementation has moved, and the verified source no longer matches what runs.

The V2 API wants the constructor arguments hex-encoded **without** the `0x` prefix. With it,
every submission is rejected with "Invalid constructor arguments provided".

## What this took

- Account: `covenantaudit` on basescan.org, email `lzpa2s@mail.instinct.com`, created and
  email-verified on 20 Dec. sepolia.basescan.org has no registration or API-key page of its own
  (both answer "This feature is not available"), and Etherscan API V2 keys come from an
  etherscan.io account, which is a separate account.
- The web form route at sepolia.basescan.org/verifyContract needs one Cloudflare Turnstile solve
  per submission. It solved once in five sessions, which is how the escrow implementation landed;
  the rest went through the API key.
- The arbitration implementation `0x8d8e3488058F83c0B43AF3D543797d1C3De392Bf` was refused with
  "does not have bytecode" for roughly forty minutes after the second upgrade while Etherscan's
  indexer caught up, even though `eth_getCode` returned its 13,170 bytes the whole time. It
  verified on retry.
