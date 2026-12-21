"""COVENANT Python SDK - synchronous client for the Autonomous Agent Enforcement Protocol."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict, List, Optional

from eth_account import Account
from eth_account.signers.local import LocalAccount
from web3 import Web3
from web3.contract import Contract
from web3.types import TxReceipt, Wei

from .config import LEGACY_V1_ADDRESSES, SDKConfig
from .types import (
    VerdictRecord,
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
from .verdict import get_verdict_record, signer_or_zero

_ABI_DIR = Path(__file__).parent / "abis"


def _load_abi(name: str) -> List[Dict[str, Any]]:
    """Load an ABI JSON file from the abis/ directory.

    Some files are committed as full Hardhat artifacts (a dict with an "abi"
    key) and others as plain ABI arrays. Both are accepted here so callers
    always get the ABI list web3 expects.
    """
    path = _ABI_DIR / f"{name}.json"
    with open(path) as f:
        data = json.load(f)
    if isinstance(data, dict):
        data = data.get("abi", [])
    return data



def _attestation_tuple(attestation: dict) -> dict:
    """Flatten an attestation dict into the five arguments submitWork takes.

    Accepted keys: version, task_id, chain_id, escrow, worker, commit, repo_hash,
    path_hash, artifact_hash, key_fingerprint, key_scheme, issued_at, repo_url,
    path, key_material, worker_signature. Hex values may be str or bytes.
    """

    def h(value, size):
        if isinstance(value, (bytes, bytearray)):
            return bytes(value)
        text = str(value)
        if text.startswith("0x"):
            text = text[2:]
        raw = bytes.fromhex(text)
        if len(raw) > size:
            raise ValueError(f"value is {len(raw)} bytes, expected at most {size}")
        return raw.rjust(size, b"\x00")

    struct = (
        int(attestation["version"]),
        int(attestation["task_id"]),
        int(attestation["chain_id"]),
        attestation["escrow"],
        attestation["worker"],
        h(attestation["commit"], 20),
        h(attestation["repo_hash"], 32),
        h(attestation["path_hash"], 32),
        h(attestation["artifact_hash"], 32),
        h(attestation["key_fingerprint"], 32),
        int(attestation["key_scheme"]),
        int(attestation["issued_at"]),
    )
    key_material = attestation["key_material"]
    if isinstance(key_material, str):
        key_material = bytes.fromhex(key_material[2:] if key_material.startswith("0x") else key_material)
    signature = attestation["worker_signature"]
    if isinstance(signature, str):
        signature = bytes.fromhex(signature[2:] if signature.startswith("0x") else signature)
    return {
        "struct": struct,
        "repo_url": attestation["repo_url"],
        "path": attestation.get("path", ""),
        "key_material": key_material,
        "worker_signature": signature,
    }


def _bytes32(value: str) -> bytes:
    """Coerce a hex string, a 0x-prefixed hash or plain text into 32 bytes.

    The contract takes bytes32; passing a str straight through made web3 raise an
    opaque encoding error instead of sending the call.
    """
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
    elif isinstance(value, str) and value.startswith("0x"):
        raw = bytes.fromhex(value[2:])
    else:
        raw = str(value).encode()
    if len(raw) > 32:
        raise ValueError(f"value is {len(raw)} bytes, expected at most 32")
    return raw.rjust(32, b"\x00")


def _hex(value: Any) -> str:
    """Render bytes as 0x-hex, leave anything else as a string."""
    if isinstance(value, (bytes, bytearray)):
        return "0x" + bytes(value).hex()
    return str(value)


class CovenantSDK:
    """Synchronous Python client for the COVENANT protocol.

    Args:
        config: SDK configuration (rpc_url, private_key, chain_id, etc.)

    Example::

        sdk = CovenantSDK(SDKConfig(rpc_url="https://sepolia.base.org"))
        agent = sdk.get_agent("0x...")
        agents = sdk.find_agents("data-analysis")
    """

    def __init__(self, config: SDKConfig) -> None:
        self._config = config
        self._w3 = Web3(Web3.HTTPProvider(config.get_rpc_url()))
        self._addresses = config.get_addresses()
        self._account: Optional[LocalAccount] = None

        if config.private_key:
            self._account = Account.from_key(config.private_key)

        # Load ABIs
        self._registry_abi = _load_abi("AgentRegistry")
        self._escrow_abi = _load_abi("TaskEscrow")
        # V5 records live in CovenantIdentity / CovenantEscrow. The legacy
        # AgentRegistry / TaskEscrow ABIs are kept for the V1-only calls.
        self._identity_abi = _load_abi("CovenantIdentity")
        self._covenant_escrow_abi = _load_abi("CovenantEscrow")
        self._market_abi = _load_abi("OpenTaskMarket")
        self._batch_abi = _load_abi("ParallelTaskBatch")
        self._collective_abi = _load_abi("AgentCollective")
        self._insurance_abi = _load_abi("AgentInsurance")
        self._receipt_abi = _load_abi("ReceiptVerifier")
        self._dispute_abi = _load_abi("DisputeArbitration")

        # The V1 ABIs below only speak to the V1 contracts, so they get the V1
        # addresses: the AgentRegistry/TaskEscrow names on ContractAddresses are
        # aliases for their V5 replacements now, and a V5 contract has none of
        # these functions.
        legacy = LEGACY_V1_ADDRESSES.get(self._config.chain_id, LEGACY_V1_ADDRESSES[84532])

        # Build contract instances
        self._registry: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(legacy["AgentRegistry"]),
            abi=self._registry_abi,
        )
        self._escrow: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(legacy["TaskEscrow"]),
            abi=self._escrow_abi,
        )
        self._market: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(self._addresses.OpenTaskMarket),
            abi=self._market_abi,
        )
        self._batch: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(self._addresses.ParallelTaskBatch),
            abi=self._batch_abi,
        )
        self._collective: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(self._addresses.AgentCollective),
            abi=self._collective_abi,
        )
        self._insurance: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(legacy["AgentInsurance"]),
            abi=self._insurance_abi,
        )
        self._receipt: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(legacy["ReceiptVerifier"]),
            abi=self._receipt_abi,
        )
        self._dispute: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(legacy["DisputeArbitration"]),
            abi=self._dispute_abi,
        )
        # V5 contracts — everything below reads these, not the V1 pair.
        self._identity: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(self._addresses.CovenantIdentity),
            abi=self._identity_abi,
        )
        self._covenant_escrow: Contract = self._w3.eth.contract(
            address=Web3.to_checksum_address(self._addresses.CovenantEscrow),
            abi=self._covenant_escrow_abi,
        )

    # =========================================================================
    # Properties
    # =========================================================================

    @property
    def addresses(self) -> ContractAddresses:
        """Contract addresses in use."""
        return self._addresses

    @property
    def w3(self) -> Web3:
        """Underlying Web3 instance."""
        return self._w3

    # =========================================================================
    # Agent Methods
    # =========================================================================

    def get_agent(self, address: str) -> AgentData:
        """Get agent profile by address.

        Args:
            address: Ethereum address of the agent.

        Returns:
            AgentData with on-chain profile fields.
        """
        checksum = Web3.to_checksum_address(address)
        result = self._identity.functions.getAgent(checksum).call()
        return self._parse_agent(result, address=checksum)

    def get_agent_count(self) -> int:
        """Get total number of registered agents (CovenantIdentity.totalAgents)."""
        return self._identity.functions.totalAgents().call()

    def find_agents(
        self,
        capability: str,
        min_reputation: Optional[int] = None,
        limit: int = 20,
    ) -> List[str]:
        """Find agents by capability tag.

        Args:
            capability: Capability string to search for.
            min_reputation: Optional minimum reputation filter.
            limit: Max results to return (default 20).

        Returns:
            List of agent addresses matching the criteria.
        """
        # V5 has no capability index: capabilities are hashed grants, so hash
        # the tag the same way the contract does and keep the holders.
        tag_hash = Web3.keccak(text=capability)
        addresses = [
            addr
            for addr in self.get_all_agents(limit=1000)
            if self._identity.functions.hasCapability(
                Web3.to_checksum_address(addr), tag_hash
            ).call()
        ]

        if min_reputation is not None:
            filtered: List[str] = []
            for addr in addresses:
                agent = self.get_agent(addr)
                if agent.reputation >= min_reputation:
                    filtered.append(addr)
                if len(filtered) >= limit:
                    break
            return filtered

        return list(addresses[:limit])

    def get_all_agents(self, offset: int = 0, limit: int = 50) -> List[str]:
        """Get all registered agent addresses.

        Args:
            offset: Unused (ABI does not support pagination).
            limit: Max results to return.

        Returns:
            List of agent addresses.
        """
        # CovenantIdentity V5 has no getAllAgents(): the AgentRegistered event
        # log is the only enumeration it offers.
        logs = self._identity.events.AgentRegistered.get_logs(
            from_block=self._from_block(), to_block="latest"
        )
        seen = set()
        addresses: List[str] = []
        for entry in logs:
            addr = entry["args"]["agent"]
            key = addr.lower()
            if key in seen:
                continue
            seen.add(key)
            addresses.append(addr)
        return list(addresses[offset : offset + limit])

    def register_agent(
        self, name: str, capabilities: List[str], stake_eth: float
    ) -> str:
        """Register a new agent on-chain.

        Args:
            name: Agent display name.
            capabilities: List of capability tags.
            stake_eth: Stake amount in ETH.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        assert self._account is not None

        stake_wei = self._w3.to_wei(stake_eth, "ether")
        # V5 register(uint96 stake, bytes32 metadataRoot) is payable; the old
        # register(string,string[]) selector does not exist and the call failed
        # at gas estimation. The name is folded into the metadata root, which is
        # the only free-form slot V5 keeps on the record. Capabilities are
        # per-agent hashed grants (grantCapability, owner-only), not part of
        # registration.
        metadata_root = Web3.keccak(text=name)
        tx = self._identity.functions.register(
            stake_wei, metadata_root
        ).build_transaction(self._base_tx(value=stake_wei))
        return self._send_transaction(tx)

    # =========================================================================
    # Task Methods
    # =========================================================================

    def get_task(self, task_id: int) -> TaskData:
        """Get task data by ID.

        Args:
            task_id: Numeric task ID.

        Returns:
            TaskData with on-chain task fields.
        """
        result = self._covenant_escrow.functions.getTask(task_id).call()
        return self._parse_task(task_id, result)

    def get_task_count(self) -> int:
        """Get total number of tasks created (CovenantEscrow.taskCount)."""
        return self._covenant_escrow.functions.taskCount().call()

    # =========================================================================
    # V5 escrow lifecycle (CovenantEscrow)
    #
    # The legacy create_task / submit_work / verify_task above talk to the V1
    # TaskEscrow ABI, which is not deployed on a V5 chain. Everything below is
    # the V5 path a client or worker actually calls, with the arguments in the
    # order the contract declares them.
    # =========================================================================

    def create_task_v5(
        self, worker: str, amount_wei: int, deadline: int, meta_hash: str
    ) -> str:
        """Create and fund a task in one call (CovenantEscrow.createTask).

        Costs ``amount_wei``, which is locked in escrow until the task completes,
        is refunded, or is settled by the arbiter.

        Args:
            worker: Worker agent address.
            amount_wei: Payment in wei; also sent as msg.value.
            deadline: Unix timestamp. Must be at least the contract minimum and
                no more than its maximum ahead of the current block.
            meta_hash: bytes32 metadata hash. The verdict binds to this value.
        """
        self._require_wallet()
        checksum = Web3.to_checksum_address(worker)
        tx = self._covenant_escrow.functions.createTask(
            checksum, amount_wei, deadline, _bytes32(meta_hash)
        ).build_transaction(self._base_tx(value=amount_wei))
        return self._send_transaction(tx)

    def fund_task_v5(self, task_id: int, amount_wei: int) -> str:
        """Add ETH to a created task's escrow (CovenantEscrow.fundTask)."""
        self._require_wallet()
        tx = self._covenant_escrow.functions.fundTask(task_id).build_transaction(
            self._base_tx(value=amount_wei)
        )
        return self._send_transaction(tx)

    def submit_work_v5(self, task_id: int, attestation: dict) -> str:
        """Worker submits the deliverable (CovenantEscrow.submitWork).

        The submission is a signed attestation: the commit, the repository and the
        tree that will be scored, plus the commit key and the worker's signature.
        The escrow refuses a bare hash, because a hash of a public URL proves
        nothing about who wrote the work.

        Allowed only while the task is Funded and up to and including its
        deadline. Reverts NotWorker, NotFunded or DeadlineExceeded.
        """
        self._require_wallet()
        att = _attestation_tuple(attestation)
        tx = self._covenant_escrow.functions.submitWork(
            task_id,
            att["struct"],
            att["repo_url"],
            att["path"],
            att["key_material"],
            att["worker_signature"],
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def complete_task_v5(self, task_id: int, client_signature: bytes) -> str:
        """Client releases the escrow (CovenantEscrow.completeTask).

        Needs a passing verdict on chain: without one the call reverts
        NoPassingVerdict. The signature is the client's over
        keccak256(abi.encodePacked(taskId, chainId, escrowAddress)).
        """
        self._require_wallet()
        tx = self._covenant_escrow.functions.completeTask(
            task_id, client_signature
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def claim_verified_task(self, task_id: int) -> str:
        """Worker releases the escrow after the deadline (claimVerifiedTask).

        The fallback for a client who goes quiet after a good verdict. Needs the
        caller to be the worker, the task Submitted, the deadline passed and a
        passing verdict on chain; otherwise the escrow reverts NotWorker,
        NotSubmitted, DeadlineNotPassed or NoPassingVerdict.
        """
        self._require_wallet()
        tx = self._covenant_escrow.functions.claimVerifiedTask(
            task_id
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def refund_expired_task(self, task_id: int) -> str:
        """Client reclaims the escrow when the worker missed the deadline.

        Needs the caller to be the client and a Funded task past its deadline;
        otherwise reverts NotClient, NotActionable or DeadlineNotPassed. The
        assigned worker loses reputation for the expiry.
        """
        self._require_wallet()
        tx = self._covenant_escrow.functions.refundExpiredTask(
            task_id
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def submit_verdict(
        self,
        task_id: int,
        score: int,
        nonce: int,
        issued_at: int,
        verifier_signature: bytes,
    ) -> str:
        """Relay a verifier-signed verdict (CovenantEscrow.submitVerdict).

        Permissionless: the EIP-712 signature is the only authority, so any
        wallet may relay it. The nonce must exceed the stored one or the call
        reverts VerdictNonceUsed, and issuedAt must be fresh or it reverts
        VerdictNotFresh. Returns whether the score cleared the threshold, which
        the caller reads back with has_passing_verdict.
        """
        self._require_wallet()
        tx = self._covenant_escrow.functions.submitVerdict(
            task_id, score, nonce, issued_at, verifier_signature
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def get_verdict(self, task_id: int) -> VerdictRecord:
        """The verdict on record, including the threshold it was judged against.

        Read as raw bytes rather than through the shipped ABI: the struct answers
        five words on the escrow deployed today and six once the upgrade queued in
        the Safe executes, and an ABI can only describe one of them. See verdict.py.
        """
        record = get_verdict_record(self._w3, self._covenant_escrow.address, task_id)
        return VerdictRecord(
            score=int(record["score"]),
            issued_at=int(record["issued_at"]),
            nonce=int(record["nonce"]),
            deliverable_hash=_hex(record["deliverable_hash"]),
            threshold=int(record["threshold"]),
            signer=signer_or_zero(record),
        )

    def has_passing_verdict(self, task_id: int) -> bool:
        """Whether the task currently holds a verdict that allows release."""
        return bool(self._covenant_escrow.functions.hasPassingVerdict(task_id).call())

    def verdict_nonce(self, task_id: int) -> int:
        """The highest verdict nonce accepted for this task; 0 when none."""
        return int(self._covenant_escrow.functions.verdictNonce(task_id).call())

    def verification_threshold(self) -> int:
        """The escrow's live release bar, in points out of 100."""
        return int(self._covenant_escrow.functions.verificationThreshold().call())

    def settle_disputed_task(self, task_id: int, client_bps: int) -> str:
        """Escrow owner or authorized arbitration closes a disputed task.

        Splits the escrow by ``client_bps`` (0-10000), pays both sides and ends
        the task as Settled. A party to the task can never call it. Reverts
        NotDisputed, InvalidBps or Unauthorized.
        """
        self._require_wallet()
        tx = self._covenant_escrow.functions.settleDisputedTask(
            task_id, client_bps
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def batch_settle(
        self,
        task_ids: List[int],
        amounts: List[int],
        signatures: List[bytes],
    ) -> str:
        """Owner-only batch release (CovenantEscrow.batchSettle).

        Every task still needs a passing verdict and its client's signature; the
        batch is not a bypass. Anything not paid to the worker is refunded to the
        client.
        """
        self._require_wallet()
        tx = self._covenant_escrow.functions.batchSettle(
            task_ids, amounts, signatures
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    # =========================================================================
    # V5 identity beyond register/get
    # =========================================================================

    def reputation_of(self, agent: str) -> int:
        """Current reputation score for an agent, 0-10000 (0 for a non-agent)."""
        return int(
            self._identity.functions.reputationOf(
                Web3.to_checksum_address(agent)
            ).call()
        )

    def increase_stake(self, amount_wei: int) -> str:
        """Add stake to the caller's own agent record."""
        self._require_wallet()
        tx = self._identity.functions.increaseStake().build_transaction(
            self._base_tx(value=amount_wei)
        )
        return self._send_transaction(tx)

    def withdraw_stake(self, amount_wei: int) -> str:
        """Withdraw part of the caller's stake.

        Reverts InsufficientStake if the record holds less, StakeBelowMinimum if
        the remainder would fall under the contract minimum.
        """
        self._require_wallet()
        tx = self._identity.functions.withdrawStake(amount_wei).build_transaction(
            self._base_tx()
        )
        return self._send_transaction(tx)

    def update_metadata(self, new_root: str) -> str:
        """Replace the caller's on-chain metadata root (bytes32)."""
        self._require_wallet()
        tx = self._identity.functions.updateMetadata(
            _bytes32(new_root)
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def deactivate(self) -> str:
        """Deactivate the caller's agent and withdraw the full stake."""
        self._require_wallet()
        tx = self._identity.functions.deactivate().build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def get_capability(self, agent: str, capability_hash: str) -> Dict[str, Any]:
        """One capability record for an agent."""
        r = self._identity.functions.getCapability(
            Web3.to_checksum_address(agent), _bytes32(capability_hash)
        ).call()
        return {
            "capability_hash": _hex(r[0]),
            "expiry": int(r[1]),
            "value_limit": int(r[2]),
            "revoked": bool(r[3]),
        }

    def grant_capability(
        self, agent: str, capability_hash: str, expiry: int, value_limit: int
    ) -> str:
        """Grant a capability. An agent may only grant to itself; the owner to anyone."""
        self._require_wallet()
        tx = self._identity.functions.grantCapability(
            Web3.to_checksum_address(agent), _bytes32(capability_hash), expiry, value_limit
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def revoke_capability(self, agent: str, capability_hash: str) -> str:
        """Revoke a capability. Permanent for that hash: restoring needs a new grant."""
        self._require_wallet()
        tx = self._identity.functions.revokeCapability(
            Web3.to_checksum_address(agent), _bytes32(capability_hash)
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def get_client_tasks(self, client: str) -> List[int]:
        """Get all task IDs for a client address.

        Args:
            client: Client's Ethereum address.

        Returns:
            List of task IDs.
        """
        checksum = Web3.to_checksum_address(client)
        return self._escrow.functions.getClientTasks(checksum).call()

    def get_worker_tasks(self, worker: str) -> List[int]:
        """Get all task IDs for a worker address.

        Args:
            worker: Worker's Ethereum address.

        Returns:
            List of task IDs.
        """
        checksum = Web3.to_checksum_address(worker)
        return self._escrow.functions.getWorkerTasks(checksum).call()

    def create_task(
        self,
        worker: str,
        payment_eth: float,
        deadline: int,
        description_hash: str,
    ) -> str:
        """Create a new task with escrowed payment.

        Args:
            worker: Worker agent address.
            payment_eth: Payment amount in ETH.
            deadline: Unix timestamp deadline.
            description_hash: IPFS CID or hash of task description.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        checksum = Web3.to_checksum_address(worker)
        tx = self._escrow.functions.createTask(
            checksum, deadline, description_hash
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def submit_work(self, task_id: int, deliverable_hash: str) -> str:
        """Submit work deliverable for a task.

        Args:
            task_id: Task ID.
            deliverable_hash: IPFS CID or hash of the deliverable.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        att = _attestation_tuple(deliverable_hash)
        tx = self._escrow.functions.submitWork(
            task_id,
            att["struct"],
            att["repo_url"],
            att["path"],
            att["key_material"],
            att["worker_signature"],
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def verify_task(self, task_id: int, success: bool) -> str:
        """Verify a submitted task and release/reject payment.

        Args:
            task_id: Task ID.
            success: True to approve, False to reject.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        tx = self._escrow.functions.verifyTask(
            task_id, success
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def dispute_task(self, task_id: int, dispute_bond_eth: float) -> str:
        """Open a dispute on a task.

        Args:
            task_id: Task ID.
            dispute_bond_eth: Dispute bond amount in ETH.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        bond_wei = self._w3.to_wei(dispute_bond_eth, "ether")
        tx = self._escrow.functions.disputeTask(
            task_id
        ).build_transaction(self._base_tx(value=bond_wei))
        return self._send_transaction(tx)

    # =========================================================================
    # Open Task Market Methods
    # =========================================================================

    def post_open_task(
        self, max_payment_eth: float, deadline: int, description_hash: str
    ) -> str:
        """Post an open task for competitive bidding.

        Args:
            max_payment_eth: Maximum payment in ETH (sent as msg.value).
            deadline: Unix timestamp deadline.
            description_hash: IPFS CID or hash of task description.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        max_payment_wei = self._w3.to_wei(max_payment_eth, "ether")
        tx = self._market.functions.postOpenTask(
            max_payment_wei, deadline, description_hash
        ).build_transaction(self._base_tx(value=max_payment_wei))
        return self._send_transaction(tx)

    def submit_bid(
        self,
        task_id: int,
        price_eth: float,
        time_estimate: int,
        proposal_hash: str,
    ) -> str:
        """Submit a bid on an open task.

        Args:
            task_id: Open task ID.
            price_eth: Bid price in ETH.
            time_estimate: Estimated completion time in seconds.
            proposal_hash: IPFS CID or hash of the proposal.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        price_wei = self._w3.to_wei(price_eth, "ether")
        tx = self._market.functions.submitBid(
            task_id, price_wei, time_estimate, proposal_hash
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def select_worker(self, task_id: int, worker: str) -> str:
        """Select a winning bidder for an open task.

        Args:
            task_id: Open task ID.
            worker: Address of the selected bidder.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        checksum = Web3.to_checksum_address(worker)
        tx = self._market.functions.selectWorker(
            task_id, checksum
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    # =========================================================================
    # Batch Operations
    # =========================================================================

    def create_batch(
        self,
        workers: List[str],
        payments: List[float],
        deadlines: List[int],
        description_hashes: List[str],
        aggregation_spec: str,
    ) -> str:
        """Create a batch of tasks for parallel execution.

        Args:
            workers: List of worker addresses.
            payments: List of payment amounts in ETH (one per worker).
            deadlines: List of deadline timestamps (seconds).
            description_hashes: List of IPFS CIDs for task descriptions.
            aggregation_spec: IPFS CID for aggregation specification.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        if not (len(workers) == len(payments) == len(deadlines) == len(description_hashes)):
            raise ValueError("All arrays must have the same length")

        checksums = [Web3.to_checksum_address(w) for w in workers]
        payments_wei = [self._w3.to_wei(p, "ether") for p in payments]
        total = sum(payments_wei)

        tx = self._batch.functions.createBatch(
            checksums, payments_wei, deadlines, description_hashes, aggregation_spec
        ).build_transaction(self._base_tx(value=total))
        return self._send_transaction(tx)

    def get_batch(self, batch_id: int) -> BatchData:
        """Get batch details by ID.

        Args:
            batch_id: Numeric batch ID.

        Returns:
            BatchData with on-chain batch fields.
        """
        result = self._batch.functions.getBatchDetails(batch_id).call()
        return BatchData(
            client=result[0],
            total_budget=result[1],
            task_ids=[int(tid) for tid in result[2]],
            aggregation_spec=result[3],
            status=BatchStatus.from_int(result[4]),
            created_at=result[5],
        )

    def get_batch_count(self) -> int:
        """Get total number of batches created."""
        return self._batch.functions.batchCounter().call()

    def check_batch_submitted(self, batch_id: int) -> bool:
        """Check if all subtasks in a batch have been submitted.

        Args:
            batch_id: Batch ID to check.

        Returns:
            True if all subtasks are submitted.
        """
        return self._batch.functions.areAllSubtasksSubmitted(batch_id).call()

    def aggregate_results(self, batch_id: int) -> str:
        """Finalize a batch by aggregating all completed task results.

        Args:
            batch_id: Batch ID to finalize.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        tx = self._batch.functions.aggregateResults(batch_id).build_transaction(
            self._base_tx()
        )
        return self._send_transaction(tx)

    def get_aggregated_result(self, batch_id: int) -> str:
        """Get the aggregated result hash after a batch is finalized.

        Args:
            batch_id: Batch ID.

        Returns:
            Aggregated result hash (bytes32 hex string).
        """
        result = self._batch.functions.getAggregatedResult(batch_id).call()
        return result.hex() if isinstance(result, bytes) else str(result)

    # =========================================================================
    # Collective Operations
    # =========================================================================

    def create_collective(
        self, min_contribution: float, max_members: int, initial_contribution: Optional[float] = None
    ) -> str:
        """Create a new agent collective.

        Args:
            min_contribution: Minimum contribution in ETH to join.
            max_members: Maximum number of members (2-100).
            initial_contribution: Initial ETH contribution (defaults to min_contribution).

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        min_wei = self._w3.to_wei(min_contribution, "ether")
        value = self._w3.to_wei(initial_contribution or min_contribution, "ether")
        tx = self._collective.functions.createCollective(
            min_wei, max_members
        ).build_transaction(self._base_tx(value=value))
        return self._send_transaction(tx)

    def join_collective(self, collective_id: int, contribution: float) -> str:
        """Join an existing collective by contributing ETH.

        Args:
            collective_id: Collective ID to join.
            contribution: Contribution amount in ETH.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        value = self._w3.to_wei(contribution, "ether")
        tx = self._collective.functions.joinCollective(
            collective_id
        ).build_transaction(self._base_tx(value=value))
        return self._send_transaction(tx)

    def launch_collective_task(
        self,
        collective_id: int,
        worker: str,
        payment: float,
        deadline: int,
        description_hash: str,
    ) -> str:
        """Launch a task from a collective's pooled funds.

        Args:
            collective_id: Collective ID.
            worker: Worker address to assign.
            payment: Payment amount in ETH.
            deadline: Deadline timestamp (seconds).
            description_hash: IPFS CID for task description.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        checksum = Web3.to_checksum_address(worker)
        payment_wei = self._w3.to_wei(payment, "ether")
        tx = self._collective.functions.launchTask(
            collective_id, checksum, payment_wei, deadline, description_hash
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def get_collective(self, collective_id: int) -> CollectiveData:
        """Get collective details by ID.

        Args:
            collective_id: Collective ID.

        Returns:
            CollectiveData with on-chain collective fields.
        """
        result = self._collective.functions.getCollective(collective_id).call()
        return CollectiveData(
            creator=result[0],
            members=list(result[1]),
            total_fund=result[2],
            selected_worker=result[3],
            task_id=result[4],
            deliverable_hash=result[5].hex() if isinstance(result[5], bytes) else str(result[5]),
            distributed=result[6],
            max_members=result[7],
        )

    def get_collective_count(self) -> int:
        """Get total number of collectives created."""
        return self._collective.functions.collectiveCounter().call()

    # =========================================================================
    # Insurance Operations
    # =========================================================================

    def join_insurance_pool(self, contribution: float) -> str:
        """Join the agent insurance pool by contributing ETH.

        Args:
            contribution: Contribution amount in ETH (min 0.01).

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        value = self._w3.to_wei(contribution, "ether")
        tx = self._insurance.functions.joinPool().build_transaction(
            self._base_tx(value=value)
        )
        return self._send_transaction(tx)

    def pay_premium(self, task_id: int, premium: float) -> str:
        """Pay insurance premium for a specific task.

        Args:
            task_id: Task ID to insure.
            premium: Premium amount in ETH.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        premium_wei = self._w3.to_wei(premium, "ether")
        tx = self._insurance.functions.payPremium(task_id).build_transaction(
            self._base_tx(value=premium_wei)
        )
        return self._send_transaction(tx)

    def claim_insurance(self, task_id: int) -> str:
        """File an insurance claim for a failed task.

        Args:
            task_id: Task ID to claim insurance for.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        tx = self._insurance.functions.claimInsurance(task_id).build_transaction(
            self._base_tx()
        )
        return self._send_transaction(tx)

    def get_pool_balance(self) -> int:
        """Get the current balance of the insurance pool.

        Returns:
            Pool balance in wei.
        """
        return self._insurance.functions.getPoolBalance().call()

    def get_member_info(self, agent_address: str) -> MemberInfo:
        """Get insurance membership info for an agent.

        Args:
            agent_address: Agent's Ethereum address.

        Returns:
            MemberInfo with membership details.
        """
        checksum = Web3.to_checksum_address(agent_address)
        result = self._insurance.functions.getMemberInfo(checksum).call()
        return MemberInfo(
            is_member=result[0],
            total_premiums_paid=result[1],
            total_claims_received=result[2],
        )

    def get_claim(self, claim_id: int) -> InsuranceClaimData:
        """Get insurance claim details.

        Args:
            claim_id: Claim ID.

        Returns:
            InsuranceClaimData with claim details.
        """
        result = self._insurance.functions.getClaim(claim_id).call()
        return InsuranceClaimData(
            task_id=result[0],
            agent=result[1],
            amount_requested=result[2],
            amount_awarded=result[3],
            is_paid=result[4],
            is_governance_vote_complete=result[5],
            votes_for=result[6],
            votes_against=result[7],
            voting_start_time=result[8],
            voting_end_time=result[9],
        )

    def get_claim_count(self) -> int:
        """Get total number of insurance claims filed."""
        return self._insurance.functions.claimCounter().call()

    def get_coverage_percent(self) -> int:
        """Get the insurance coverage percentage.

        Returns:
            Coverage percent (e.g., 80 means 80% of task payment is covered).
        """
        return self._insurance.functions.CLAIM_COVERAGE_PERCENT().call()

    # =========================================================================
    # Milestone Operations
    # =========================================================================

    def create_milestone_task(
        self,
        worker: str,
        total_payment: float,
        deadline: int,
        description_hash: str,
        milestone_descriptions: List[str],
        milestone_payments: List[float],
    ) -> str:
        """Create a task with milestone-based payments.

        Args:
            worker: Worker agent address.
            total_payment: Total payment in ETH (sum of milestones).
            deadline: Unix timestamp deadline.
            description_hash: IPFS CID for task description.
            milestone_descriptions: List of milestone description hashes.
            milestone_payments: List of milestone payment amounts in ETH.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        checksum = Web3.to_checksum_address(worker)
        total_wei = self._w3.to_wei(total_payment, "ether")
        payments_wei = [self._w3.to_wei(p, "ether") for p in milestone_payments]
        tx = self._escrow.functions.createTaskWithMilestones(
            checksum, total_wei, deadline, description_hash,
            milestone_descriptions, payments_wei
        ).build_transaction(self._base_tx(value=total_wei))
        return self._send_transaction(tx)

    def submit_milestone(self, task_id: int, milestone_index: int, deliverable_hash: str) -> str:
        """Submit a deliverable for a specific milestone.

        Args:
            task_id: Task ID.
            milestone_index: Milestone index (0-based).
            deliverable_hash: IPFS CID of milestone deliverable.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        tx = self._escrow.functions.submitMilestone(
            task_id, milestone_index, deliverable_hash
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def verify_milestone(self, task_id: int, milestone_index: int, success: bool) -> str:
        """Verify a submitted milestone and release its payment.

        Args:
            task_id: Task ID.
            milestone_index: Milestone index (0-based).
            success: Whether the milestone passes verification.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        tx = self._escrow.functions.verifyMilestone(
            task_id, milestone_index, success
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def get_milestone(self, task_id: int, milestone_index: int) -> MilestoneData:
        """Get details of a specific milestone.

        Args:
            task_id: Task ID.
            milestone_index: Milestone index (0-based).

        Returns:
            MilestoneData with milestone details.
        """
        result = self._escrow.functions.getMilestone(task_id, milestone_index).call()
        return MilestoneData(
            description_hash=result[0],
            payment_amount=result[1],
            completed=result[2],
            paid=result[3],
            deliverable_hash=result[4],
            submitted_at=result[5],
        )

    def get_milestone_count(self, task_id: int) -> int:
        """Get the number of milestones in a task.

        Args:
            task_id: Task ID.

        Returns:
            Number of milestones.
        """
        return self._escrow.functions.getMilestoneCount(task_id).call()

    # =========================================================================
    # Receipt Operations
    # =========================================================================

    def get_receipts(self, address: str) -> List[ReceiptData]:
        """Get all ERC-8004 receipts for an address.

        Args:
            address: Ethereum address to look up receipts for.

        Returns:
            List of ReceiptData for the address.
        """
        checksum = Web3.to_checksum_address(address)
        receipt_ids = self._receipt.functions.getReceiptsByAgent(checksum).call()
        results = []
        for rid in receipt_ids:
            try:
                results.append(self.get_receipt(rid.hex() if isinstance(rid, bytes) else str(rid)))
            except Exception:
                continue
        return results

    def get_receipt(self, receipt_id: str) -> ReceiptData:
        """Get a specific ERC-8004 receipt by ID.

        Args:
            receipt_id: Receipt ID as bytes32 hex string.

        Returns:
            ReceiptData with receipt details.
        """
        if isinstance(receipt_id, str) and receipt_id.startswith("0x"):
            rid = bytes.fromhex(receipt_id[2:])
        else:
            rid = receipt_id.encode() if isinstance(receipt_id, str) else receipt_id
        result = self._receipt.functions.getReceipt(rid).call()
        return ReceiptData(
            receipt_id=result[0].hex() if isinstance(result[0], bytes) else str(result[0]),
            issuer=result[1],
            counterparty=result[2],
            interaction_type=result[3],
            data_hash=result[4].hex() if isinstance(result[4], bytes) else str(result[4]),
            timestamp=result[5],
            block_number=result[6],
            is_valid=result[7],
        )

    def get_receipt_count(self, address: str) -> int:
        """Get the total number of receipts issued for an agent address.

        Args:
            address: Agent's Ethereum address.

        Returns:
            Number of receipts.
        """
        checksum = Web3.to_checksum_address(address)
        return self._receipt.functions.getAgentReceiptCount(checksum).call()

    # =========================================================================
    # Query Operations
    # =========================================================================

    def submit_query(self, task_id: int, query_text: str, query_type: int) -> str:
        """Submit a query about a task during execution.

        Args:
            task_id: Task ID.
            query_text: The query text.
            query_type: Query type (0=Specification, 1=Resource, 2=Feasibility).

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        tx = self._escrow.functions.submitQuery(
            task_id, query_text, query_type
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def respond_to_query(self, task_id: int, response_text: str) -> str:
        """Respond to a worker's query about a task.

        Args:
            task_id: Task ID.
            response_text: The response text.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        tx = self._escrow.functions.respondToQuery(
            task_id, response_text
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def get_query(self, task_id: int, query_id: int) -> QueryData:
        """Get details of a specific query.

        Args:
            task_id: Task ID.
            query_id: Query index (0-based).

        Returns:
            QueryData with query details.
        """
        result = self._escrow.functions.getQuery(task_id, query_id).call()
        return QueryData(
            sender=result[0],
            query_text=result[1],
            query_type=QueryType.from_int(result[2]),
            response=result[3],
            responded=result[4],
            created_at=result[5],
            responded_at=result[6],
        )

    def get_query_count(self, task_id: int) -> int:
        """Get the number of queries submitted on a task.

        Args:
            task_id: Task ID.

        Returns:
            Number of queries.
        """
        return self._escrow.functions.getQueryCount(task_id).call()

    # =========================================================================
    # Dispute Operations
    # =========================================================================

    def file_dispute(self, task_id: int, bond_eth: float) -> str:
        """File a formal dispute on a task.

        Args:
            task_id: Task ID to dispute.
            bond_eth: Dispute bond amount in ETH.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        bond_wei = self._w3.to_wei(bond_eth, "ether")
        tx = self._dispute.functions.disputeTask(task_id).build_transaction(
            self._base_tx(value=bond_wei)
        )
        return self._send_transaction(tx)

    def cast_vote(self, dispute_id: int, in_favor_of_worker: bool) -> str:
        """Cast a vote on a dispute.

        Args:
            dispute_id: Dispute ID.
            in_favor_of_worker: True to vote for worker, False for client.

        Returns:
            Transaction hash.
        """
        self._require_wallet()
        tx = self._dispute.functions.castVote(
            dispute_id, in_favor_of_worker
        ).build_transaction(self._base_tx())
        return self._send_transaction(tx)

    def get_dispute(self, dispute_id: int) -> DisputeData:
        """Get dispute details by ID.

        Args:
            dispute_id: Dispute ID.

        Returns:
            DisputeData with dispute details.
        """
        result = self._dispute.functions.getDispute(dispute_id).call()
        return DisputeData(
            task_id=result[0],
            client=result[1],
            worker=result[2],
            dispute_bond=result[3],
            jurors=list(result[4]),
            resolved=result[5],
            worker_wins=result[6],
            created_at=result[7],
            voting_ends_at=result[8],
        )

    def get_dispute_count(self) -> int:
        """Get total number of disputes filed."""
        return self._dispute.functions.disputeCounter().call()

    # =========================================================================
    # Stats & Leaderboard
    # =========================================================================

    def get_stats(self) -> Dict[str, Any]:
        """Get aggregate protocol stats.

        Returns:
            Dictionary with protocol statistics.
        """
        agent_count = self._registry.functions.getAgentCount().call()
        task_count = self._escrow.functions.taskCounter().call()
        return {
            "total_agents": agent_count,
            "total_tasks": task_count,
        }

    def get_leaderboard(self, limit: int = 10) -> List[AgentData]:
        """Get top agents ranked by reputation.

        Args:
            limit: Number of top agents to return.

        Returns:
            List of AgentData sorted by reputation (highest first).
        """
        addresses = self._registry.functions.getAllAgents().call()
        agents = []
        for addr in addresses:
            try:
                agent = self.get_agent(addr)
                if agent.is_active:
                    agents.append(agent)
            except Exception:
                continue
        agents.sort(key=lambda a: a.reputation, reverse=True)
        return agents[:limit]

    # =========================================================================
    # Private Helpers
    # =========================================================================

    def _require_wallet(self) -> None:
        """Raise if no private key is configured."""
        if not self._account:
            raise RuntimeError(
                "Private key required for write operations. "
                "Pass private_key in SDKConfig."
            )

    def _base_tx(self, value: int = 0) -> Dict[str, Any]:
        """Build base transaction parameters."""
        assert self._account is not None
        return {
            "from": self._account.address,
            "nonce": self._w3.eth.get_transaction_count(self._account.address),
            "gas": 0,  # estimated below
            "maxFeePerGas": self._w3.eth.gas_price * 2,
            "maxPriorityFeePerGas": self._w3.to_wei(1, "gwei"),
            "value": value,
            "chainId": self._config.chain_id,
        }

    def _send_transaction(self, tx: Dict[str, Any]) -> str:
        """Estimate gas, sign, and send a transaction. Returns tx hash."""
        assert self._account is not None
        # _base_tx seeds gas with 0 as a placeholder. Passing that placeholder
        # to eth_estimateGas makes the node reject the call ("requires at least
        # 21776 gas but got 0"), so estimate without the field and set it after.
        tx.pop("gas", None)
        tx["gas"] = self._w3.eth.estimate_gas(tx)
        signed = self._account.sign_transaction(tx)
        tx_hash = self._w3.eth.send_raw_transaction(signed.raw_transaction)
        return tx_hash.hex()

    @staticmethod
    def _parse_agent(result: tuple, address: Optional[str] = None) -> AgentData:
        """Parse a V5 CovenantIdentity.AgentRecord into AgentData.

        The record is (owner, stake, reputation, registeredAt, lastActivity,
        active, metadataRoot) — seven fields, in that order. Decoding it as the
        legacy twelve-field AgentRegistry record is what raised
        BadFunctionCallOutput.
        """
        if len(result) != 7:
            raise ValueError(
                f"expected the 7-field V5 agent record, got {len(result)} fields"
            )
        owner, stake, reputation, registered_at, last_activity, active, metadata_root = result
        return AgentData(
            did=metadata_root.hex() if isinstance(metadata_root, (bytes, bytearray)) else str(metadata_root),
            wallet=owner,
            reputation=reputation,
            is_active=bool(active),
            # Not part of the V5 record.
            tasks_completed=0,
            tasks_failed=0,
            staked_amount=stake,
            registered_at=registered_at,
            last_task_at=last_activity,
            name="",
            total_value_transacted=0,
            capabilities=[],
        )

    @staticmethod
    def _parse_task(task_id: int, result: tuple) -> TaskData:
        """Parse a V5 CovenantEscrow.Task into TaskData.

        The record is (client, worker, amount, deadline, status, disputeCount,
        metaHash) — seven fields, in that order. The legacy thirteen-field
        TaskEscrow record is what used to be decoded here.
        """
        if len(result) != 7:
            raise ValueError(
                f"expected the 7-field V5 task record, got {len(result)} fields"
            )
        client, worker, amount, deadline, status, _dispute_count, meta_hash = result
        return TaskData(
            task_id=task_id,
            client=client,
            worker=worker,
            payment=amount,
            deadline=deadline,
            description_hash=meta_hash.hex() if isinstance(meta_hash, (bytes, bytearray)) else str(meta_hash),
            # Not part of the V5 record.
            deliverable_hash="",
            status=TaskStatus.from_int(status),
            created_at=0,
            completed_at=0,
            priority=0,
            uses_milestones=False,
            parent_task_id=0,
        )

    def _from_block(self) -> int:
        """First block to scan for events: COVENANT_FROM_BLOCK, else 0."""
        raw = os.environ.get("COVENANT_FROM_BLOCK")
        if raw is None or raw == "":
            return 0
        return int(raw)
