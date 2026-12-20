# Basescan verification record

Status: **one of thirteen verified**. The escrow implementation
`0xA242d5151307c9a70Ac1699E34C35Bde771c332f` is verified as an exact match on
sepolia.basescan.org. The other twelve implementations and all thirteen proxies are not.

The form route needs a Cloudflare Turnstile solve on each submission. It solved once, which is
how escrow landed, and then failed on five consecutive sessions (three in one session, two on
fresh leases), so the remaining twelve cannot be driven through the form. An Etherscan API V2
key turns them into one command each; the apiURL is already pointed at V2 in
`contracts/hardhat.config.cjs`.

Every implementation below was compiled with solc 0.8.24+commit.e11b9ed9, optimizer enabled,
runs 1, and is behind a UUPS ERC1967 proxy. The Standard-Json-Input for each contract is
generated from the build artifacts (`hre.artifacts.getBuildInfo(...).input`), so the compiler
settings and sources match the build exactly.

| contract | proxy | implementation | impl bytes | proxy verified | impl verified |
| --- | --- | --- | --- | --- | --- |
| CovenantIdentity | `0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf` | `0x943137008098a372887D1f2aeAfDBFBADE96050c` | 9676 | no | no |
| CovenantEscrow | `0x1764F36fe6b1181e168A8691E5fc2048Fa634B61` | `0xA242d5151307c9a70Ac1699E34C35Bde771c332f` | 15960 | no | **yes, exact match** |
| CovenantSettlement | `0x2950207C766D32aA17dA32072E21b8Dbb7C7f7aD` | `0x90BF83feE36fF8A3500E8Ec2244324D6c2bFB53b` | 9843 | no | no |
| CovenantArbitration | `0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e` | `0xDF094F902C966B678F32C13495B4CE5c72731a90` | 9773 | no | no |
| CovenantAttestation | `0xc05735483E687FeAa55A4969bd92bEEC29339921` | `0x5b59159AfFd4c3e5572cffF9aA97a5616C6bae69` | 6587 | no | no |
| CovenantGovernance | `0x6Fd03a63dF7534a65e0Fddf8854B5460152506F2` | `0xc70aadFc6E3477397560F2b6B065E1A90EE64a50` | 8303 | no | no |
| TrainingMarketplace | `0xBA38Ee1b7132aC7A5F120F9c0D0b7316bCB0D988` | `0xdf8E6F61169C8345c129635d844898005424ff9A` | 5697 | no | no |
| GrantProgram | `0xC3fA6e58D951Bb170E124009B3b6513468DC87de` | `0x5ae956b3307E52aA14A07391C53D4A03f8d3fC74` | 5547 | no | no |
| InsurancePool | `0x3D574639C9e45D4C72048E7955131B5af158b6d3` | `0xf0b24f7D06b9426b5b3CCb1e41D39e308F50C820` | 5901 | no | no |
| RevisionManager | `0xb7c4b001C082d1cedbD93aF41F3d3B8687E52FBE` | `0xb928F249546fF8733fA14C19396Ea557F64E1470` | 6041 | no | no |
| MultiTokenEscrow | `0x4E513ca07639eB97196cBd68bca2C2d779938473` | `0x739939fC586c6b59803EE1A34d1842E189D73c44` | 5883 | no | no |
| ParallelTaskBatch | `0x24C038325e00A0A4b3798C5cC42fB0b24899ffA1` | `0xC9531Ba4C51ff239Aa2c8b69f46847B007bDAD8A` | 8367 | no | no |
| AgentCollective | `0x2F23aC943379C48D9195c0168B7d5f229a2aCEC4` | `0x583Da333F15F30E1Bd283AcE12Cb6cAC7a25984D` | 6828 | no | no |

## A known-good starting point for the escrow

The December escrow implementation `0xA242d5151307c9a70Ac1699E34C35Bde771c332f` is 15,960 bytes
and byte-identical to the artifact compiled from main's source apart from one byte at offset
7714, which is the immutable address the deployed copy embeds and the artifact zeroes. So the
deployed bytecode was built from the source in this repository, and anyone reproducing the
verification should expect an exact match rather than a partial one.

## The attempt, and why it stopped

- Account: `covenantaudit` on basescan.org, email `lzpa2s@mail.instinct.com`, created and
  email-verified on 20 Dec. sepolia.basescan.org has no registration or API-key page of its own
  (both answer "This feature is not available"), and Etherscan API V2 keys come from an
  etherscan.io account, which is a separate account.
- Route used: the web form at sepolia.basescan.org/verifyContract, Standard-Json-Input.
- Escrow implementation `0xA242d5151307c9a70Ac1699E34C35Bde771c332f`: address, compiler type,
  version and MIT license accepted, terms accepted, step 2 reached, `CovenantEscrow.json`
  (520,424 bytes) uploaded and listed by the page.
- The submit click hung the tab: JavaScript evaluation timed out twice, then the page rendered
  without its form (zero `input[type=file]` elements). The contract is still unverified.
- That is the form's anti-bot path failing, not a compiler-settings or constructor-argument
  rejection: no verification result was ever returned.

## What to do next

1. With an Etherscan API key (Etherscan V2, one key for all chains), change the `baseSepolia`
   `apiURL` in `contracts/hardhat.config.*` to `https://api.etherscan.io/v2/api` with
   `chainid: 84532`, then run `hardhat verify` for each proxy and implementation above.
2. Or retry the web form, one contract per attempt, starting with the escrow.
