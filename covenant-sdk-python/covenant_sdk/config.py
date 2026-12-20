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
        AgentRegistry="0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf",
        TaskEscrow="0x1764F36fe6b1181e168A8691E5fc2048Fa634B61",
        ReceiptVerifier="0xc05735483E687FeAa55A4969bd92bEEC29339921",
        OpenTaskMarket="0xF163007a42f00dB4D1296186A9BD07B28fe2a4a7",
        ParallelTaskBatch="0x24C038325e00A0A4b3798C5cC42fB0b24899ffA1",
        AgentCollective="0x2F23aC943379C48D9195c0168B7d5f229a2aCEC4",
        AgentInsurance="0x3D574639C9e45D4C72048E7955131B5af158b6d3",
        DisputeArbitration="0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e",
        COVENANTRouter="0xD139a54CcE4d34ebD893E47d8bFA4fcA14f6d022",
        CovenantIdentity="0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf",
        CovenantEscrow="0x1764F36fe6b1181e168A8691E5fc2048Fa634B61",
        CovenantSettlement="0x2950207C766D32aA17dA32072E21b8Dbb7C7f7aD",
        CovenantArbitration="0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e",
        CovenantAttestation="0xc05735483E687FeAa55A4969bd92bEEC29339921",
        CovenantGovernance="0x6Fd03a63dF7534a65e0Fddf8854B5460152506F2",
        InsurancePool="0x3D574639C9e45D4C72048E7955131B5af158b6d3",
        TrainingMarketplace="0xBA38Ee1b7132aC7A5F120F9c0D0b7316bCB0D988",
        GrantProgram="0xC3fA6e58D951Bb170E124009B3b6513468DC87de",
        RevisionManager="0xb7c4b001C082d1cedbD93aF41F3d3B8687E52FBE",
        MultiTokenEscrow="0x4E513ca07639eB97196cBd68bca2C2d779938473",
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

# The June V1 deployment, still live on Base Sepolia. These five names also
# appear in ContractAddresses, where they now alias their V5 replacements; the
# V1 ABIs the SDK loads for its legacy methods cannot call a V5 contract, so
# those contract instances are built from these addresses instead.
LEGACY_V1_ADDRESSES: Dict[int, Dict[str, str]] = {
    84532: {
        "AgentRegistry": "0x0003072b15d2c299d46bC5FfE7785E803895E614",
        "TaskEscrow": "0x787a26f68536A53D9DB5De63a79Ef21ACA24F71C",
        "ReceiptVerifier": "0xEb81ba101a4AE738F8a7eB1d8E636DaD8A96832a",
        "DisputeArbitration": "0x3e3Eaf5309E1cf952EB92a4d4285880EB5f7480c",
        "AgentInsurance": "0x5Cf2268d2b199bB55171F9191e2b9138e60a4EF8",
    },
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
