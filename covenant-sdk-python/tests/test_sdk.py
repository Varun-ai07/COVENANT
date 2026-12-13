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
    def test_parse_agent_maps_every_field(self):
        result = (
            b"\x01" * 32,  # did
            "0x1111111111111111111111111111111111111111",  # wallet
            42,  # reputation
            True,  # is_active
            7,  # tasks_completed
            1,  # tasks_failed
            900,  # staked_amount
            1_700_000_000,  # registered_at
            1_700_000_500,  # last_task_at
            "agent-one",  # name
            1234,  # total_value_transacted
            ["data-analysis"],  # capabilities
        )
        agent = CovenantSDK._parse_agent(result)
        self.assertEqual(agent.reputation, 42)
        self.assertTrue(agent.is_active)
        self.assertEqual(agent.tasks_completed, 7)
        self.assertEqual(agent.staked_amount, 900)
        self.assertEqual(agent.name, "agent-one")
        self.assertEqual(agent.capabilities, ["data-analysis"])

    def test_parse_task_maps_status_enum(self):
        result = (
            "0x1111111111111111111111111111111111111111",  # client
            "0x2222222222222222222222222222222222222222",  # worker
            1000,  # payment
            1_700_000_000,  # deadline
            b"\x02" * 32,  # description_hash
            b"\x03" * 32,  # deliverable_hash
            1,  # status
            1_699_000_000,  # created_at
            0,  # completed_at
            2,  # priority
            0,  # uses_milestones index 10 filler
            False,  # uses_milestones
            0,  # parent_task_id
        )
        task = CovenantSDK._parse_task(9, result)
        self.assertEqual(task.task_id, 9)
        self.assertEqual(task.payment, 1000)
        self.assertEqual(task.status, TaskStatus.from_int(1))


class TestMethodSurface(unittest.TestCase):
    """The documented method counts. Update the README in the same commit."""

    def test_covenant_sdk_public_surface(self):
        public = [n for n in dir(CovenantSDK) if not n.startswith("_")]
        methods = [n for n in public if callable(getattr(CovenantSDK, n))]
        properties = [n for n in public if not callable(getattr(CovenantSDK, n))]
        # 53 methods + the addresses/w3 properties = 55 public members
        self.assertEqual(len(methods), 53, methods)
        self.assertEqual(sorted(properties), ["addresses", "w3"])

    def test_v5_public_method_count(self):
        public = [
            name
            for name in dir(CovenantSDKV5)
            if not name.startswith("_") and callable(getattr(CovenantSDKV5, name))
        ]
        self.assertEqual(len(public), 62, public)

    def test_v5_client_builds_offline(self):
        # every V5 ABI must load as a list, or web3 refuses the contract
        sdk = CovenantSDKV5(SDKConfig(chain_id=84532))
        self.assertIsNotNone(sdk)


if __name__ == "__main__":
    unittest.main()
