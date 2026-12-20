"""Tests for the COVENANT Python SDK.

Run with:  python -m unittest discover -s covenant-sdk-python/tests -v
"""

from __future__ import annotations

import json
import re
import unittest
from dataclasses import replace
from pathlib import Path

import covenant_sdk
from covenant_sdk import CovenantSDK, CovenantSDKV5, SDKConfig
from covenant_sdk.config import DEFAULT_ADDRESSES, DEFAULT_RPC_URLS
from covenant_sdk.types import ContractAddresses, TaskStatus

PACKAGE_ROOT = Path(covenant_sdk.__file__).parent
REPO_ROOT = PACKAGE_ROOT.parent.parent

HEX_ADDRESS = re.compile(r"^0x[0-9a-fA-F]{40}$")


class TestVersion(unittest.TestCase):
    def test_setup_py_and_package_agree(self):
        setup_py = (REPO_ROOT / "covenant-sdk-python" / "setup.py").read_text()
        # setup.py reads the version from the package instead of repeating it
        self.assertIn("_read_version()", setup_py)
        self.assertNotRegex(setup_py, r'version\s*=\s*"\d')

    def test_repo_version_matches_package(self):
        root_pkg = json.loads((REPO_ROOT / "package.json").read_text())
        self.assertEqual(covenant_sdk.__version__, root_pkg["version"])


class TestSDKConfig(unittest.TestCase):
    def test_default_rpc_follows_chain(self):
        self.assertEqual(SDKConfig(chain_id=84532).get_rpc_url(), DEFAULT_RPC_URLS[84532])
        self.assertEqual(SDKConfig(chain_id=8453).get_rpc_url(), DEFAULT_RPC_URLS[8453])

    def test_explicit_rpc_wins(self):
        cfg = SDKConfig(chain_id=84532, rpc_url="http://127.0.0.1:8545")
        self.assertEqual(cfg.get_rpc_url(), "http://127.0.0.1:8545")

    def test_unknown_chain_is_rejected(self):
        with self.assertRaises(ValueError):
            SDKConfig(chain_id=1).get_rpc_url()
        with self.assertRaises(ValueError):
            SDKConfig(chain_id=1).get_addresses()

    def test_default_addresses_are_valid(self):
        addresses = SDKConfig(chain_id=84532).get_addresses()
        for name in ("AgentRegistry", "TaskEscrow", "ReceiptVerifier"):
            self.assertRegex(getattr(addresses, name), HEX_ADDRESS)

    def test_overrides_are_merged_over_defaults(self):
        override = "0x4444444444444444444444444444444444444444"
        defaults = DEFAULT_ADDRESSES[84532]
        merged = SDKConfig(
            chain_id=84532,
            contract_addresses=replace(defaults, AgentRegistry=override),
        ).get_addresses()
        self.assertEqual(merged.AgentRegistry, override)
        self.assertEqual(merged.TaskEscrow, defaults.TaskEscrow)


class TestABIs(unittest.TestCase):
    def test_every_abi_ships_and_parses(self):
        abi_dir = PACKAGE_ROOT / "abis"
        files = sorted(abi_dir.glob("*.json"))
        self.assertGreaterEqual(len(files), 15)
        for path in files:
            data = json.loads(path.read_text())
            # committed either as a plain ABI array or as a Hardhat artifact
            abi = data["abi"] if isinstance(data, dict) else data
            self.assertIsInstance(abi, list, f"{path.name} has no ABI array")
            self.assertTrue(abi, f"{path.name} is empty")

    def test_loaded_abis_are_always_lists(self):
        from covenant_sdk.sdk import _load_abi

        for path in sorted((PACKAGE_ROOT / "abis").glob("*.json")):
            abi = _load_abi(path.stem)
            self.assertIsInstance(abi, list, path.name)
            self.assertTrue(abi, path.name)

    def test_contracts_used_by_the_sdk_have_abis(self):
        for name in ("AgentRegistry", "TaskEscrow", "OpenTaskMarket", "ReceiptVerifier"):
            self.assertTrue((PACKAGE_ROOT / "abis" / f"{name}.json").exists(), name)


class TestSDKConstruction(unittest.TestCase):
    def test_builds_without_a_private_key(self):
        sdk = CovenantSDK(SDKConfig(chain_id=84532))
        self.assertIsNone(sdk._account)
        self.assertRegex(sdk.addresses.AgentRegistry, HEX_ADDRESS)

    def test_write_without_key_raises(self):
        sdk = CovenantSDK(SDKConfig(chain_id=84532))
        with self.assertRaises(RuntimeError) as ctx:
            sdk._require_wallet()
        self.assertIn("Private key required", str(ctx.exception))

    def test_accepts_a_private_key(self):
        key = "0x" + "11" * 32
        sdk = CovenantSDK(SDKConfig(chain_id=84532, private_key=key))
        self.assertIsNotNone(sdk._account)
        sdk._require_wallet()  # does not raise


class TestParsing(unittest.TestCase):
    def test_parse_agent_maps_the_seven_v5_fields(self):
        result = (
            "0x1111111111111111111111111111111111111111",  # owner
            900,  # stake
            42,  # reputation
            1_700_000_000,  # registeredAt
            1_700_000_500,  # lastActivity
            True,  # active
            b"\x01" * 32,  # metadataRoot
        )
        agent = CovenantSDK._parse_agent(result)
        self.assertEqual(agent.wallet, "0x1111111111111111111111111111111111111111")
        self.assertEqual(agent.staked_amount, 900)
        self.assertEqual(agent.reputation, 42)
        self.assertEqual(agent.registered_at, 1_700_000_000)
        self.assertEqual(agent.last_task_at, 1_700_000_500)
        self.assertTrue(agent.is_active)
        self.assertEqual(agent.did, (b"\x01" * 32).hex())

    def test_parse_agent_rejects_a_legacy_twelve_field_tuple(self):
        legacy = tuple(range(12))
        with self.assertRaises(ValueError):
            CovenantSDK._parse_agent(legacy)

    def test_parse_task_maps_the_seven_v5_fields(self):
        result = (
            "0x1111111111111111111111111111111111111111",  # client
            "0x2222222222222222222222222222222222222222",  # worker
            1000,  # amount
            1_700_000_000,  # deadline
            2,  # status — Funded in V5
            0,  # disputeCount
            b"\x02" * 32,  # metaHash
        )
        task = CovenantSDK._parse_task(9, result)
        self.assertEqual(task.task_id, 9)
        self.assertEqual(task.payment, 1000)
        self.assertEqual(task.deadline, 1_700_000_000)
        self.assertEqual(task.description_hash, (b"\x02" * 32).hex())
        self.assertEqual(task.status, TaskStatus.Funded)

    def test_parse_task_rejects_a_legacy_thirteen_field_tuple(self):
        legacy = tuple(range(13))
        with self.assertRaises(ValueError):
            CovenantSDK._parse_task(1, legacy)

    def test_every_v5_status_value_maps_to_its_own_name(self):
        expected = ["Unset", "Created", "Funded", "Submitted", "Disputed", "Completed", "Failed", "Cancelled"]
        self.assertEqual([TaskStatus.from_int(i).name for i in range(8)], expected)


class TestV5WiringAgainstTheRealABIs(unittest.TestCase):
    """Build the client offline and decode the ABIs that ship with the package.

    Nothing here talks to a node: constructing a web3 Contract is local, and the
    ABI is the one committed under covenant_sdk/abis.
    """

    def setUp(self):
        # A local-node config with no RPC traffic.
        self.sdk = CovenantSDK(SDKConfig(chain_id=31337, rpc_url="http://127.0.0.1:8545"))

    def _components(self, contract, function_name):
        fn = contract.get_function_by_name(function_name)
        return fn.abi["outputs"][0]["components"]

    def test_chain_31337_configures_the_v5_contracts(self):
        addresses = DEFAULT_ADDRESSES[31337]
        self.assertRegex(addresses.CovenantIdentity, HEX_ADDRESS)
        self.assertRegex(addresses.CovenantEscrow, HEX_ADDRESS)

    def test_agent_record_is_read_from_covenant_identity(self):
        self.assertEqual(
            self.sdk._identity.address.lower(),
            self.sdk.addresses.CovenantIdentity.lower(),
        )
        names = [c["name"] for c in self._components(self.sdk._identity, "getAgent")]
        self.assertEqual(
            names,
            ["owner", "stake", "reputation", "registeredAt", "lastActivity", "active", "metadataRoot"],
        )

    def test_task_record_is_read_from_covenant_escrow(self):
        self.assertEqual(
            self.sdk._covenant_escrow.address.lower(),
            self.sdk.addresses.CovenantEscrow.lower(),
        )
        names = [c["name"] for c in self._components(self.sdk._covenant_escrow, "getTask")]
        self.assertEqual(
            names,
            ["client", "worker", "amount", "deadline", "status", "disputeCount", "metaHash"],
        )

    def test_abi_field_order_matches_the_decoder_order(self):
        # Encode a record in the ABI's own field order and decode it through the
        # SDK parser: a shifted index would land a value in the wrong attribute.
        components = self._components(self.sdk._identity, "getAgent")
        values = {
            "owner": "0x" + "ab" * 20,
            "stake": 7,
            "reputation": 321,
            "registeredAt": 1_700_000_111,
            "lastActivity": 1_700_000_222,
            "active": True,
            "metadataRoot": b"\x09" * 32,
        }
        record = tuple(values[c["name"]] for c in components)
        agent = CovenantSDK._parse_agent(record)
        self.assertEqual(agent.wallet, values["owner"])
        self.assertEqual(agent.staked_amount, values["stake"])
        self.assertEqual(agent.reputation, values["reputation"])
        self.assertEqual(agent.registered_at, values["registeredAt"])
        self.assertEqual(agent.last_task_at, values["lastActivity"])
        self.assertEqual(agent.is_active, values["active"])
        self.assertEqual(agent.did, values["metadataRoot"].hex())

        components = self._components(self.sdk._covenant_escrow, "getTask")
        values = {
            "client": "0x" + "11" * 20,
            "worker": "0x" + "22" * 20,
            "amount": 5,
            "deadline": 1_800_000_000,
            "status": 5,
            "disputeCount": 2,
            "metaHash": b"\x07" * 32,
        }
        record = tuple(values[c["name"]] for c in components)
        task = CovenantSDK._parse_task(3, record)
        self.assertEqual(task.client, values["client"])
        self.assertEqual(task.worker, values["worker"])
        self.assertEqual(task.payment, values["amount"])
        self.assertEqual(task.deadline, values["deadline"])
        self.assertEqual(task.status, TaskStatus.Completed)
        self.assertEqual(task.description_hash, values["metaHash"].hex())

    def test_v5_count_selectors_exist_and_legacy_ones_do_not(self):
        self.assertIsNotNone(self.sdk._identity.get_function_by_name("totalAgents"))
        self.assertIsNotNone(self.sdk._covenant_escrow.get_function_by_name("taskCount"))
        for legacy in ("getAgentCount",):
            with self.assertRaises(ValueError):
                self.sdk._identity.get_function_by_name(legacy)
        with self.assertRaises(ValueError):
            self.sdk._covenant_escrow.get_function_by_name("taskCounter")

    def test_register_is_uint96_plus_bytes32_and_payable(self):
        fn = self.sdk._identity.get_function_by_name("register")
        self.assertEqual([i["type"] for i in fn.abi["inputs"]], ["uint96", "bytes32"])
        self.assertEqual(fn.abi["stateMutability"], "payable")


class TestMethodSurface(unittest.TestCase):
    """The documented method counts. Update the README in the same commit."""

    def test_covenant_sdk_public_surface(self):
        public = [n for n in dir(CovenantSDK) if not n.startswith("_")]
        methods = [n for n in public if callable(getattr(CovenantSDK, n))]
        properties = [n for n in public if not callable(getattr(CovenantSDK, n))]
        # 74 methods + the addresses/w3 properties = 76 public members.
        # Grew from 53 with the V5 escrow lifecycle (create/fund/submit/complete,
        # claim, refund, verdict read/relay, arbiter settlement), the identity
        # stake and capability paths, and reputation_of.
        self.assertEqual(len(methods), 74, methods)
        self.assertEqual(sorted(properties), ["addresses", "w3"])

    def test_v5_public_method_count(self):
        public = [
            name
            for name in dir(CovenantSDKV5)
            if not name.startswith("_") and callable(getattr(CovenantSDKV5, name))
        ]
        # 62 -> 66: void_dispute, split_bps_of, dispute_void_window, settle_disputed_task
        # 66 -> 69: post_arbiter_bond, challenge_ruling, resolve_appeal
        # 69 -> 70: withdraw_arbiter_bond, so a posted bond is never stranded
        self.assertEqual(len(public), 70, public)

    def test_v5_client_builds_offline(self):
        # every V5 ABI must load as a list, or web3 refuses the contract
        sdk = CovenantSDKV5(SDKConfig(chain_id=84532))
        self.assertIsNotNone(sdk)


if __name__ == "__main__":
    unittest.main()
