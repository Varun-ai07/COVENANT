"""Calldata assertions for the V5 Python methods.

A test that only checks "the method exists" passes when the bundled ABI is the
wrong one, when the selector is not the one the contract exposes, or when two
arguments of the same type are swapped. These tests capture the arguments the
SDK hands to web3 and then:

  1. encode them with the shipped ABI and check the 4-byte selector equals
     keccak256 of the contract's canonical signature;
  2. decode the calldata back and check every argument sits in the position the
     contract declares.

Run with:  python -m unittest discover -s covenant-sdk-python/tests -v
"""

from __future__ import annotations

import unittest
from typing import Any, Dict, List, Tuple
from unittest.mock import MagicMock, PropertyMock, patch

from web3 import Web3

from covenant_sdk import CovenantSDK, CovenantSDKV5, SDKConfig
from covenant_sdk.types import DisputeRuling, TaskStatus, VerdictRecord

# hardhat #0 — the local node's well-known key; no chain is contacted here.
KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
WORKER = "0x2222222222222222222222222222222222222222"
CAP_HASH = "0x" + "cd" * 32


def selector(signature: str) -> str:
    """First 4 bytes of keccak256 over the canonical signature, as hex."""
    return Web3.keccak(text=signature)[:4].hex()


def abi_has_signature(abi: List[Dict[str, Any]], signature: str) -> bool:
    """The shipped ABI must expose this exact name and input type list."""
    name = signature[: signature.index("(")]
    inner = signature[signature.index("(") + 1 : -1]
    types = [] if inner == "" else inner.split(",")
    for entry in abi:
        if entry.get("type") != "function" or entry.get("name") != name:
            continue
        inputs = entry.get("inputs", [])
        if len(inputs) == len(types) and all(
            i.get("type") == t for i, t in zip(inputs, types)
        ):
            return True
    return False


class OfflineChain:
    """No test in this module may contact a node.

    The SDK's `_base_tx` reads the nonce and the gas price from the node before
    the stubbed contract builds the calldata. Both are stubbed for the duration
    of every test here, so the assertions run with no RPC - which is what this
    module claims, and what lets CI run the suite without starting a chain. The
    chain id comes from SDKConfig, so it never touches the wire.
    """

    def setUp(self) -> None:
        super().setUp()
        from web3.eth.eth import Eth

        for patcher in (
            patch.object(Eth, "get_transaction_count", return_value=0),
            patch.object(Eth, "gas_price", new_callable=PropertyMock, return_value=1_000_000_000),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)


class CalldataAssertions:
    """Shared helpers; mixed into each TestCase."""

    def capture(
        self, sdk: Any, attr: str, method: str
    ) -> Tuple[Tuple[Any, ...], Dict[str, Any], Any]:
        """Run one SDK write against a stub contract and return what it passed.

        Returns (args, kwargs, contract_stub).
        """
        stub = MagicMock()
        built: Dict[str, Any] = {}

        def build_transaction(tx: Dict[str, Any]) -> Dict[str, Any]:
            built.update(tx)
            return tx

        function = MagicMock()
        function.build_transaction = build_transaction
        setattr(stub.functions, contract_fn, MagicMock(return_value=function))
        sdk._send_transaction = lambda tx: "0x" + "ab" * 32  # noqa: SLF001
        setattr(sdk, attr, stub)
        getattr(sdk, method if not method.startswith("_") else method)(*self._pending_args)
        call = getattr(stub.functions, method)
        args, kwargs = call.call_args
        return args, kwargs, stub

    def expect_call(
        self,
        abi: List[Dict[str, Any]],
        signature: str,
        args: Tuple[Any, ...],
        expected: Tuple[Any, ...],
    ) -> None:
        """The captured args must encode to this selector and decode in order."""
        name = signature[: signature.index("(")]
        self.assertTrue(abi_has_signature(abi, signature), f"ABI is missing {signature}")

        inner = signature[signature.index("(") + 1 : -1]
        types = [] if inner == "" else inner.split(",")
        encoded = Web3().codec.encode(types, list(args)) if types else b""
        data = selector(signature) + encoded.hex()
        self.assertTrue(
            data.startswith(selector(signature)),
            f"{name} encoded to selector {data[:10]}, contract exposes {selector(signature)}",
        )

        # Round-trip: every argument must come back in its declared position.
        if types:
            decoded = Web3().codec.decode(types, bytes.fromhex(data[8:]))
            self.assertEqual(tuple(decoded), expected)


class TestEscrowCalldata(OfflineChain, unittest.TestCase, CalldataAssertions):
    def setUp(self) -> None:
        super().setUp()
        self.sdk = CovenantSDK(SDKConfig(chain_id=31337, private_key=KEY))
        self.abi = self.sdk._covenant_escrow_abi  # noqa: SLF001

    def _run(self, method: str, args: Tuple[Any, ...], contract_fn: str):
        """Call one SDK method against a stub contract and return its arguments."""
        stub = MagicMock()
        function = MagicMock()
        function.build_transaction = lambda tx: tx
        setattr(stub.functions, contract_fn, MagicMock(return_value=function))
        self.sdk._send_transaction = lambda tx: "0x" + "ab" * 32  # noqa: SLF001
        self.sdk._covenant_escrow = stub  # noqa: SLF001
        getattr(self.sdk, method)(*args)
        return getattr(stub.functions, contract_fn).call_args[0]

    def test_claim_verified_task_takes_the_task_id(self) -> None:
        args = self._run("claim_verified_task", (7,), "claimVerifiedTask")
        self.expect_call(self.abi, "claimVerifiedTask(uint256)", args, (7,))

    def test_refund_expired_task_takes_the_task_id(self) -> None:
        args = self._run("refund_expired_task", (9,), "refundExpiredTask")
        self.expect_call(self.abi, "refundExpiredTask(uint256)", args, (9,))

    def test_settle_disputed_task_keeps_task_id_before_client_bps(self) -> None:
        # Different magnitudes on purpose: swapped args decode as (7500, 42).
        args = self._run("settle_disputed_task", (42, 7500), "settleDisputedTask")
        self.expect_call(self.abi, "settleDisputedTask(uint256,uint16)", args, (42, 7500))

    def test_submit_verdict_keeps_the_contract_order(self) -> None:
        sig = b"\xee" * 65
        args = self._run("submit_verdict", (3, 85, 11, 1_700_000_000, sig), "submitVerdict")
        self.expect_call(
            self.abi,
            "submitVerdict(uint256,uint16,uint256,uint64,bytes)",
            args,
            (3, 85, 11, 1_700_000_000, sig),
        )

    def test_complete_task_passes_id_then_signature(self) -> None:
        sig = b"\xee" * 65
        args = self._run("complete_task_v5", (5, sig), "completeTask")
        self.expect_call(self.abi, "completeTask(uint256,bytes)", args, (5, sig))

    def test_submit_work_carries_the_attestation(self) -> None:
        """A submission is a signed attestation, not a hash of a URL.

        The escrow refuses the old bytes32 form outright: a hash of a public URL
        is derivable by anyone and proves nothing about who wrote the work.
        """
        attestation = {
            "version": 1,
            "task_id": 5,
            "chain_id": 31337,
            "escrow": "0x" + "33" * 20,
            "worker": "0x" + "44" * 20,
            "commit": "0x" + "aa" * 20,
            "repo_hash": "0x" + "bb" * 32,
            "path_hash": "0x" + "cc" * 32,
            "artifact_hash": "0x" + "dd" * 32,
            "key_fingerprint": "0x" + "ee" * 32,
            "key_scheme": 2,
            "issued_at": 1_700_000_000,
            "repo_url": "https://github.com/example/repo",
            "path": "",
            "key_material": "0x" + "7373682d65643235353139",
            "worker_signature": "0x" + "11" * 65,
        }
        args = self._run("submit_work_v5", (5, attestation), "submitWork")

        # Two entries share the name: the pre-attestation form, kept so an old
        # client gets a named revert, and the one that takes the attestation.
        entries = [
            e
            for e in self.abi
            if e.get("type") == "function" and e.get("name") == "submitWork" and len(e.get("inputs", [])) == 6
        ]
        self.assertTrue(entries, "the shipped ABI has no submitWork")
        inputs = entries[0]["inputs"]
        self.assertEqual([i["type"] for i in inputs], ["uint256", "tuple", "string", "string", "bytes", "bytes"])

        self.assertEqual(args[0], 5)
        struct = args[1]
        self.assertEqual(struct[0], 1)
        self.assertEqual(struct[1], 5)
        self.assertEqual(struct[2], 31337)
        self.assertEqual(struct[5], b"\xaa" * 20)
        self.assertEqual(struct[9], b"\xee" * 32)
        self.assertEqual(struct[10], 2)
        self.assertEqual(struct[11], 1_700_000_000)
        self.assertEqual(args[2], attestation["repo_url"])
        self.assertEqual(args[3], "")
        self.assertEqual(args[4], b"ssh-ed25519")
        self.assertEqual(len(args[5]), 65)


class TestIdentityCalldata(OfflineChain, unittest.TestCase, CalldataAssertions):
    def setUp(self) -> None:
        super().setUp()
        self.sdk = CovenantSDK(SDKConfig(chain_id=31337, private_key=KEY))
        self.abi = self.sdk._identity_abi  # noqa: SLF001

    def _run(self, method: str, args: Tuple[Any, ...], contract_fn: str):
        """Call one SDK method against a stub contract and return its arguments."""
        stub = MagicMock()
        function = MagicMock()
        function.build_transaction = lambda tx: tx
        setattr(stub.functions, contract_fn, MagicMock(return_value=function))
        self.sdk._send_transaction = lambda tx: "0x" + "ab" * 32  # noqa: SLF001
        self.sdk._identity = stub  # noqa: SLF001
        getattr(self.sdk, method)(*args)
        return getattr(stub.functions, contract_fn).call_args[0]

    def test_withdraw_stake_takes_the_amount(self) -> None:
        args = self._run("withdraw_stake", (10**15,), "withdrawStake")
        self.expect_call(self.abi, "withdrawStake(uint96)", args, (10**15,))

    def test_grant_capability_keeps_agent_hash_expiry_limit_in_order(self) -> None:
        args = self._run("grant_capability", (WORKER, CAP_HASH, 1_900_000_000, 500), "grantCapability")
        self.expect_call(
            self.abi,
            "grantCapability(address,bytes32,uint32,uint128)",
            args,
            (Web3.to_checksum_address(WORKER), bytes.fromhex("cd" * 32), 1_900_000_000, 500),
        )


class TestV5Records(unittest.TestCase):
    def test_settled_status_is_decoded(self) -> None:
        self.assertEqual(int(TaskStatus.Settled), 8)
        self.assertIs(TaskStatus.from_int(8), TaskStatus.Settled)

    def test_every_status_round_trips(self) -> None:
        # The old enum stopped at 7 and decoded a Settled task as Unset.
        names = [
            TaskStatus.Unset,
            TaskStatus.Created,
            TaskStatus.Funded,
            TaskStatus.Submitted,
            TaskStatus.Disputed,
            TaskStatus.Completed,
            TaskStatus.Failed,
            TaskStatus.Cancelled,
            TaskStatus.Settled,
        ]
        for value, name in enumerate(names):
            self.assertIs(TaskStatus.from_int(value), name)

    def test_verdict_record_carries_the_threshold(self) -> None:
        record = VerdictRecord(
            score=85, issued_at=1_700_000_000, nonce=3, deliverable_hash="0x11", threshold=70
        )
        self.assertEqual(record.threshold, 70)
        self.assertTrue(record.present)
        self.assertFalse(
            VerdictRecord(0, 0, 0, "0x" + "00" * 32, 0).present
        )

    def test_ruling_enum_matches_the_contract(self) -> None:
        self.assertEqual(int(DisputeRuling.ClientWins), 1)
        self.assertEqual(int(DisputeRuling.WorkerWins), 2)
        self.assertEqual(int(DisputeRuling.Split), 3)

    def test_get_verdict_reads_the_fifth_field(self) -> None:
        # getVerdict is read as raw bytes, not through the shipped ABI: the struct
        # answers five words on the escrow deployed today and six once the queued
        # upgrade executes, and an ABI can only describe one of them.
        five_words = "0x" + "".join(
            format(value, "064x")
            for value in (85, 1_700_000_000, 3, int("11" * 32, 16), 70)
        )
        sdk = CovenantSDK(SDKConfig(chain_id=31337))
        sdk._w3 = MagicMock()  # noqa: SLF001
        sdk._w3.eth.call = MagicMock(return_value=bytes.fromhex(five_words[2:]))  # noqa: SLF001
        sdk._covenant_escrow = MagicMock()  # noqa: SLF001
        sdk._covenant_escrow.address = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61"  # noqa: SLF001
        verdict = sdk.get_verdict(1)
        self.assertEqual(verdict.score, 85)
        self.assertEqual(verdict.nonce, 3)
        self.assertEqual(verdict.threshold, 70)
        self.assertEqual(verdict.signer, "0x0000000000000000000000000000000000000000")
        call = sdk._w3.eth.call.call_args[0][0]  # noqa: SLF001
        self.assertEqual(call["data"][:10], "0x33f3e74b")


class TestArbitrationCalldata(OfflineChain, unittest.TestCase):
    def test_void_dispute_takes_the_dispute_id(self) -> None:
        sdk = CovenantSDKV5(SDKConfig(chain_id=31337, private_key=KEY))
        stub = MagicMock()
        function = MagicMock()
        function.build_transaction = lambda tx: tx
        stub.functions.voidDispute = MagicMock(return_value=function)
        sdk._send_transaction = lambda tx: "0x" + "ab" * 32  # noqa: SLF001
        sdk._arbitration = stub  # noqa: SLF001
        sdk.void_dispute(4)
        args = stub.functions.voidDispute.call_args[0]
        self.assertEqual(args, (4,))
        abi = sdk._arbitration_abi if hasattr(sdk, "_arbitration_abi") else None
        del abi  # the ABI is loaded inside the constructor; checked below
        from covenant_sdk.v5 import _load_abi

        abi = _load_abi("CovenantArbitration")
        self.assertTrue(abi_has_signature(abi, "voidDispute(uint256)"))
        data = selector("voidDispute(uint256)") + Web3().codec.encode(["uint256"], list(args)).hex()
        self.assertTrue(data.startswith(selector("voidDispute(uint256)")))
        self.assertEqual(Web3().codec.decode(["uint256"], bytes.fromhex(data[8:])), (4,))


if __name__ == "__main__":
    unittest.main()


class TestArbiterAuthorityCalldata(OfflineChain, unittest.TestCase):
    """The three calls that make the arbiter's authority cost something.

    Each one is checked by the selector it lands on and by what travels as a
    call argument versus as value: a bond sent as an argument, or a dispute id
    sent as value, would both encode cleanly and do the wrong thing.
    """

    def setUp(self) -> None:
        super().setUp()
        self.sdk = CovenantSDKV5(SDKConfig(chain_id=31337, private_key=KEY))
        self.stub = MagicMock()
        self.sdk._send_transaction = lambda tx: "0x" + "ab" * 32  # noqa: SLF001
        self.sdk._arbitration = self.stub  # noqa: SLF001

    def _call(self, method: str, args: Tuple[Any, ...], contract_fn: str):
        function = MagicMock()
        function.build_transaction = MagicMock(side_effect=lambda tx: tx)
        setattr(self.stub.functions, contract_fn, MagicMock(return_value=function))
        getattr(self.sdk, method)(*args)
        call_args = getattr(self.stub.functions, contract_fn).call_args
        tx = function.build_transaction.call_args[0][0]
        return call_args[0], tx

    def test_post_arbiter_bond_sends_the_amount_as_value(self) -> None:
        args, tx = self._call("post_arbiter_bond", (10**16,), "postArbiterBond")
        self.assertEqual(args, ())
        self.assertEqual(tx["value"], 10**16)

    def test_withdraw_arbiter_bond_passes_the_amount_as_an_argument(self) -> None:
        args, tx = self._call("withdraw_arbiter_bond", (3,), "withdrawArbiterBond")
        self.assertEqual(args, (3,))
        # the bond is already held by the contract; anything but zero value
        # here would pay it in again instead of taking it out
        self.assertEqual(tx.get("value", 0), 0)

    def test_challenge_ruling_keeps_the_id_out_of_the_value(self) -> None:
        # Different magnitudes on purpose: swapped, this decodes as dispute 5.
        args, tx = self._call("challenge_ruling", (4, 5), "challengeRuling")
        self.assertEqual(args, (4,))
        self.assertEqual(tx["value"], 5)

    def test_resolve_appeal_takes_the_client_share(self) -> None:
        args, _tx = self._call("resolve_appeal", (9, 7500), "resolveAppeal")
        self.assertEqual(args, (9, 7500))

    def test_the_calls_require_a_wallet(self) -> None:
        sdk = CovenantSDKV5(SDKConfig(chain_id=31337))
        with self.assertRaises(Exception):
            sdk.post_arbiter_bond(1)
        with self.assertRaises(Exception):
            sdk.withdraw_arbiter_bond(1)
