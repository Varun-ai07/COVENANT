"""Chain configuration and contract addresses for the COVENANT SDK."""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Dict, Optional

from .types import ContractAddresses

# Default contract addresses by chain ID
DEFAULT_ADDRESSES: Dict[int, ContractAddresses] = {
    # Base Sepolia Testnet
    84532: ContractAddresses(
        AgentRegistry="0x0003072b15d2c299d46bC5FfE7785E803895E614",
        TaskEscrow="0x787a26f68536A53D9DB5De63a79Ef21ACA24F71C",
        ReceiptVerifier="0xEb81ba101a4AE738F8a7eB1d8E636DaD8A96832a",
        OpenTaskMarket="0xF163007a42f00dB4D1296186A9BD07B28fe2a4a7",
        ParallelTaskBatch="0xaE8C7897ED19A38B416b7B32E58F820d8D5Cd5D8",
        AgentCollective="0xfc5E4f36e7477F744D1d99dEf13caC02e1C0f9cE",
        AgentInsurance="0x5Cf2268d2b199bB55171F9191e2b9138e60a4EF8",
        DisputeArbitration="0x3e3Eaf5309E1cf952EB92a4d4285880EB5f7480c",
        COVENANTRouter="0xD139a54CcE4d34ebD893E47d8bFA4fcA14f6d022",
        CovenantIdentity="0xFa1bFd34290bf12A2F09Ea24Cda05E71cc79c1fF",
        CovenantEscrow="0x130e2027eB57C427Bf63E2B06d35B10CB20C4b77",
        CovenantSettlement="0x61124E9aDAd3167ED1DB644a901a5838c8725251",
        CovenantArbitration="0x4e7abC16c7f8bB65501bb451073a969345611D1d",
        CovenantAttestation="0x945d1576B71fA332e16B5a5fBD6Ca661B4DD1b8D",
        CovenantGovernance="0x128A14cf46D3a34c963AcF85a6EdEf6aF7A25342",
        InsurancePool="0x7855E3BDf7d5FdCa33fF911E8B4B034263214371",
        TrainingMarketplace="0x9A34ea8a30eD68c18b4Eb51B80916B90a7118f3D",
        GrantProgram="0xE6ce269829E6c33A9038e055De026A804C5c464A",
        RevisionManager="0xAEB709652712307092FE10Ffa0a58a0850b82Ad8",
        MultiTokenEscrow="0x1930240Ab0c6D6a2d42733a4715067F355761DC1",
    ),
    # Hardhat Local
    #
    # A local node has no permanent addresses: deploy-v5.cjs prints a fresh set
    # on every run. The V5 values below are the ones a clean
    # `npx hardhat node` + `node scripts/deploy-v5.cjs --network localhost`
    # produces (the deploy sequence is deterministic from an empty chain).
    # Any other deployment should pass SDKConfig(contract_addresses=...), and
    # COVENANT_IDENTITY_ADDRESS / COVENANT_ESCROW_ADDRESS in the environment
    # override just those two.
    #
    # CovenantIdentity and CovenantEscrow are the two the SDK reads for every
    # agent and task call, so those must be right.
    31337: ContractAddresses(
        CovenantIdentity="0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512",
        CovenantEscrow="0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9",
        CovenantSettlement="0x5FC8d32690cc91D4c39d9d3abcBD16989F875707",
        CovenantArbitration="0xa513E6E4b8f2a923D98304ec87F64353C4D5C853",
        CovenantAttestation="0x8A791620dd6260079BF849Dc5567aDC3F2FdC318",
        CovenantGovernance="0xB7f8BC63BbcaD18155201308C8f3540b07f84F5e",
        InsurancePool="0x9A9f2CCfdE556A7E9Ff0848998Aa4a0CFD8863AE",
        TrainingMarketplace="0x0DCd1Bf9A1b36cE34237eEaFef220932846BCD82",
        GrantProgram="0x0B306BF915C4d645ff596e518fAf3F9669b97016",
        RevisionManager="0x3Aa5ebB10DC797CAC828524e59A333d0A371443c",
        # Not deployed by deploy-v5.cjs (extensions live in deploy-extensions.cjs)
        ParallelTaskBatch="0x0000000000000000000000000000000000000000",
        AgentCollective="0x0000000000000000000000000000000000000000",
        MultiTokenEscrow="0x0000000000000000000000000000000000000000",
        COVENANTRouter="0x0000000000000000000000000000000000000000",
        # Legacy V1 contracts are not deployed by deploy-v5.cjs
        AgentRegistry="0x0000000000000000000000000000000000000000",
        TaskEscrow="0x0000000000000000000000000000000000000000",
        ReceiptVerifier="0x0000000000000000000000000000000000000000",
        OpenTaskMarket="0x0000000000000000000000000000000000000000",
        AgentInsurance="0x0000000000000000000000000000000000000000",
        DisputeArbitration="0x0000000000000000000000000000000000000000",
    ),
    # Base Mainnet (placeholder)
    8453: ContractAddresses(
        AgentRegistry="0x0000000000000000000000000000000000000000",
        TaskEscrow="0x0000000000000000000000000000000000000000",
        ReceiptVerifier="0x0000000000000000000000000000000000000000",
        OpenTaskMarket="0x0000000000000000000000000000000000000000",
        ParallelTaskBatch="0x0000000000000000000000000000000000000000",
        AgentCollective="0x0000000000000000000000000000000000000000",
        AgentInsurance="0x0000000000000000000000000000000000000000",
        DisputeArbitration="0x0000000000000000000000000000000000000000",
        COVENANTRouter="0x0000000000000000000000000000000000000000",
    ),
}

# Default RPC URLs by chain ID
DEFAULT_RPC_URLS: Dict[int, str] = {
    84532: "https://sepolia.base.org",
    8453: "https://mainnet.base.org",
    31337: "http://localhost:8545",
}


@dataclass
class SDKConfig:
    """Configuration for the COVENANT SDK."""

    rpc_url: Optional[str] = None
    private_key: Optional[str] = None
    chain_id: int = 84532
    contract_addresses: Optional[ContractAddresses] = None

    def get_rpc_url(self) -> str:
        """Get the RPC URL, falling back to the default for the chain."""
        if self.rpc_url:
            return self.rpc_url
        url = DEFAULT_RPC_URLS.get(self.chain_id)
        if not url:
            raise ValueError(
                f"No default RPC URL for chain {self.chain_id}. "
                f"Pass rpc_url explicitly."
            )
        return url

    def get_addresses(self) -> ContractAddresses:
        """Get contract addresses: explicit overrides, then env, then defaults."""
        defaults = DEFAULT_ADDRESSES.get(self.chain_id)
        if not defaults:
            raise ValueError(
                f"Unsupported chain ID: {self.chain_id}. "
                f"Supported: {list(DEFAULT_ADDRESSES.keys())}"
            )

        # The two contracts every agent and task call goes through can also be
        # set from the environment, so a local deployment works without code
        # changes.
        env_overrides = {
            "CovenantIdentity": os.environ.get("COVENANT_IDENTITY_ADDRESS"),
            "CovenantEscrow": os.environ.get("COVENANT_ESCROW_ADDRESS"),
        }

        merged = {
            k: env_overrides.get(k) or getattr(defaults, k)
            for k in ContractAddresses.__dataclass_fields__
        }
        if self.contract_addresses:
            for k in ContractAddresses.__dataclass_fields__:
                value = getattr(self.contract_addresses, k)
                if value:
                    merged[k] = value
        return ContractAddresses(**merged)
