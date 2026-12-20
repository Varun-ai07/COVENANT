"""Data types for the COVENANT Python SDK."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import IntEnum
from typing import List, Optional


class TaskStatus(IntEnum):
    """Task lifecycle status, in the order CovenantEscrow V5 declares it.

    The contract enum is
    ``None, Created, Funded, Submitted, Disputed, Completed, Failed, Cancelled,
    Settled``.
    Slot 0 has no Python name (``None`` is a keyword), so it is ``Unset`` here;
    no task is ever created in it.

    ``Settled`` was appended by the contract so every older slot keeps its
    number: a disputed task closed by the arbiter lands there, not on Completed
    or Failed. Decoding it as ``Unset`` (the old behaviour for slot 8) made a
    settled task look like one that had never been created.

    The previous values were the legacy V1 order (Funded at 1, Completed at 4),
    so a V5 record decoded through them reported a Funded task as InProgress and
    a Completed task as Failed.
    """

    Unset = 0  # on chain: TaskStatus.None
    Created = 1
    Funded = 2
    Submitted = 3
    Disputed = 4
    Completed = 5
    Failed = 6
    Cancelled = 7
    Settled = 8

    @classmethod
    def from_int(cls, value: int) -> "TaskStatus":
        try:
            return cls(value)
        except ValueError:
            return cls.Unset


class DisputeRuling(IntEnum):
    """CovenantArbitration.DisputeRuling, by the value the contract stores."""

    None_ = 0
    ClientWins = 1
    WorkerWins = 2
    Split = 3

    @classmethod
    def from_int(cls, value: int) -> "DisputeRuling":
        try:
            return cls(value)
        except ValueError:
            return cls.None_


@dataclass
class VerdictRecord:
    """CovenantEscrow.VerdictRecord as the contract returns it.

    ``threshold`` is the release bar in force when the verdict was accepted, not
    the live one: raising the bar later cannot strand a task that already passed,
    so compare ``score`` against this, and use ``has_passing_verdict`` for the
    release question.
    """

    score: int
    issued_at: int
    nonce: int
    deliverable_hash: str
    threshold: int
    # Appended after threshold by the self-judging fix. Positional, so read it
    # last: a verdict written before the field existed decodes it as the zero
    # address, which is what makes an unsigned legacy verdict not passing.
    signer: str = "0x0000000000000000000000000000000000000000"

    @property
    def present(self) -> bool:
        """False when no verdict has ever been recorded for the task."""
        return self.nonce != 0


class BatchStatus(IntEnum):
    """Batch lifecycle status."""

    Pending = 0
    InProgress = 1
    Aggregated = 2
    Completed = 3
    Failed = 4

    @classmethod
    def from_int(cls, value: int) -> "BatchStatus":
        try:
            return cls(value)
        except ValueError:
            return cls.Pending


class QueryType(IntEnum):
    """Query type for task clarification."""

    Specification = 0
    Resource = 1
    Feasibility = 2

    @classmethod
    def from_int(cls, value: int) -> "QueryType":
        try:
            return cls(value)
        except ValueError:
            return cls.Specification


@dataclass(frozen=True)
class AgentData:
    """Agent profile data returned from CovenantIdentity.getAgent().

    CovenantIdentity V5 stores seven fields:
    ``owner, stake, reputation, registeredAt, lastActivity, active, metadataRoot``.
    The fields below are mapped onto them: ``wallet`` is the owner, ``did`` is
    the metadata root, ``staked_amount`` is the stake and ``last_task_at`` is
    the last activity. ``name``, ``capabilities``, ``tasks_completed``,
    ``tasks_failed`` and ``total_value_transacted`` are not part of the V5
    record, so they are empty here rather than guessed; capabilities are
    per-agent hashed grants checked with ``hasCapability``.
    """

    did: str  # bytes32 hex — metadataRoot
    wallet: str  # owner
    reputation: int
    is_active: bool
    tasks_completed: int
    tasks_failed: int
    staked_amount: int  # wei
    registered_at: int  # unix timestamp
    last_task_at: int  # lastActivity
    name: str
    total_value_transacted: int  # wei
    capabilities: List[str]


@dataclass(frozen=True)
class TaskData:
    """Task data returned from CovenantEscrow.getTask().

    CovenantEscrow V5 stores seven fields:
    ``client, worker, amount, deadline, status, disputeCount, metaHash``.
    ``payment`` is the amount and ``description_hash`` is the meta hash. The V5
    record has no deliverable hash, priority, milestone flag or parent task, so
    those fields stay empty instead of carrying a guessed value.
    """

    task_id: int
    client: str
    worker: str
    payment: int  # wei — amount
    deadline: int  # unix timestamp
    description_hash: str  # metaHash
    deliverable_hash: str
    status: TaskStatus
    created_at: int
    completed_at: int
    priority: int
    uses_milestones: bool
    parent_task_id: int


@dataclass(frozen=True)
class BatchData:
    """Batch data returned from ParallelTaskBatch.getBatchDetails()."""

    client: str
    total_budget: int  # wei
    task_ids: List[int]
    aggregation_spec: str
    status: BatchStatus
    created_at: int


@dataclass(frozen=True)
class CollectiveData:
    """Collective data returned from AgentCollective.getCollective()."""

    creator: str
    members: List[str]
    total_fund: int  # wei
    selected_worker: str
    task_id: int
    deliverable_hash: str
    distributed: bool
    max_members: int


@dataclass(frozen=True)
class InsuranceClaimData:
    """Insurance claim data returned from AgentInsurance.getClaim()."""

    task_id: int
    agent: str
    amount_requested: int  # wei
    amount_awarded: int  # wei
    is_paid: bool
    is_governance_vote_complete: bool
    votes_for: int
    votes_against: int
    voting_start_time: int
    voting_end_time: int


@dataclass(frozen=True)
class MemberInfo:
    """Insurance pool member info returned from AgentInsurance.getMemberInfo()."""

    is_member: bool
    total_premiums_paid: int  # wei
    total_claims_received: int  # wei


@dataclass(frozen=True)
class MilestoneData:
    """Milestone data returned from TaskEscrow.getMilestone()."""

    description_hash: str
    payment_amount: int  # wei
    completed: bool
    paid: bool
    deliverable_hash: str
    submitted_at: int


@dataclass(frozen=True)
class ReceiptData:
    """ERC-8004 receipt data returned from ReceiptVerifier.getReceipt()."""

    receipt_id: str  # bytes32 hex
    issuer: str
    counterparty: str
    interaction_type: str
    data_hash: str  # bytes32 hex
    timestamp: int
    block_number: int
    is_valid: bool


@dataclass(frozen=True)
class QueryData:
    """Query data returned from TaskEscrow.getQuery()."""

    sender: str
    query_text: str
    query_type: QueryType
    response: str
    responded: bool
    created_at: int
    responded_at: int


@dataclass(frozen=True)
class DisputeData:
    """Dispute data returned from DisputeArbitration.getDispute()."""

    task_id: int
    client: str
    worker: str
    dispute_bond: int  # wei
    jurors: List[str]
    resolved: bool
    worker_wins: bool
    created_at: int
    voting_ends_at: int


@dataclass(frozen=True)
class ContractAddresses:
    """Deployed contract addresses for a given chain."""

    AgentRegistry: str
    TaskEscrow: str
    ReceiptVerifier: str
    OpenTaskMarket: str
    ParallelTaskBatch: str
    AgentCollective: str
    AgentInsurance: str
    DisputeArbitration: str
    COVENANTRouter: str
    # V5 contracts
    CovenantIdentity: str = ""
    CovenantEscrow: str = ""
    CovenantSettlement: str = ""
    CovenantArbitration: str = ""
    CovenantAttestation: str = ""
    CovenantGovernance: str = ""
    InsurancePool: str = ""
    TrainingMarketplace: str = ""
    GrantProgram: str = ""
    RevisionManager: str = ""
    MultiTokenEscrow: str = ""
