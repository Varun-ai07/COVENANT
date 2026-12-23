"""COVENANT Python SDK - Autonomous Agent Enforcement Protocol client."""

from .config import DEFAULT_ADDRESSES, DEFAULT_RPC_URLS, SDKConfig
from .errors import (
    CovenantConfigError,
    CovenantContractError,
    CovenantError,
    CovenantInputError,
    CovenantNetworkError,
    translate_errors,
)
from .sdk import CovenantSDK
from .v5 import CovenantSDKV5
from .types import (
    AgentData,
    BatchData,
    BatchStatus,
    CollectiveData,
    ContractAddresses,
    DisputeData,
    InsuranceClaimData,
    MemberInfo,
    MilestoneData,
    QueryData,
    QueryType,
    ReceiptData,
    TaskData,
    TaskStatus,
)

# Every public SDK method reports failures as CovenantError, with the exit code a
# script needs to tell a retry (3) from a config fix (4) from a bad request (2).
translate_errors(CovenantSDK)
translate_errors(CovenantSDKV5)

__all__ = [
    "CovenantError",
    "CovenantInputError",
    "CovenantNetworkError",
    "CovenantConfigError",
    "CovenantContractError",
    "CovenantSDK",
    "CovenantSDKV5",
    "SDKConfig",
    "AgentData",
    "BatchData",
    "BatchStatus",
    "CollectiveData",
    "ContractAddresses",
    "DisputeData",
    "InsuranceClaimData",
    "MemberInfo",
    "MilestoneData",
    "QueryData",
    "QueryType",
    "ReceiptData",
    "TaskData",
    "TaskStatus",
    "DEFAULT_ADDRESSES",
    "DEFAULT_RPC_URLS",
]

__version__ = "3.1.8"
