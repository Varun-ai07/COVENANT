"""The Python SDK's address tables against the deployment record.

The rest of the suite checks that an address looks like an address. This file
checks which address it is: the published defaults have to be the contracts the
record says are deployed, or a user on defaults talks to a superseded
deployment and nothing in CI notices.

Run with:  python -m unittest discover -s covenant-sdk-python/tests -v
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path

import covenant_sdk
from covenant_sdk.config import DEFAULT_ADDRESSES, LEGACY_V1_ADDRESSES

PACKAGE_ROOT = Path(covenant_sdk.__file__).parent
REPO_ROOT = PACKAGE_ROOT.parent.parent
RECORD = json.loads(
    (REPO_ROOT / "contracts/v5/deployed-addresses.baseSepolia.json").read_text()
)["contracts"]

# The V1 names the SDK still carries, and the V5 contract that replaced each.
ALIASES = {
    "AgentRegistry": "CovenantIdentity",
    "TaskEscrow": "CovenantEscrow",
    "ReceiptVerifier": "CovenantAttestation",
    "DisputeArbitration": "CovenantArbitration",
    "AgentInsurance": "InsurancePool",
}


class TestBaseSepoliaAddresses(unittest.TestCase):
    def setUp(self):
        self.addresses = DEFAULT_ADDRESSES[84532]

    def test_every_recorded_contract_matches_the_record(self):
        for name, address in RECORD.items():
            with self.subTest(contract=name):
                self.assertEqual(
                    getattr(self.addresses, name).lower(),
                    address.lower(),
                    f"{name} is not the contract {name} in the deployment record",
                )

    def test_aliases_point_at_their_v5_replacements(self):
        for alias, replacement in ALIASES.items():
            with self.subTest(alias=alias):
                self.assertEqual(
                    getattr(self.addresses, alias).lower(),
                    RECORD[replacement].lower(),
                    f"{alias} must name its V5 replacement, {replacement}",
                )

    def test_legacy_table_keeps_the_v1_contracts_and_never_a_v5_one(self):
        legacy = LEGACY_V1_ADDRESSES[84532]
        self.assertEqual(set(legacy), set(ALIASES))
        v5 = {address.lower() for address in RECORD.values()}
        for name, address in legacy.items():
            with self.subTest(contract=name):
                self.assertNotIn(
                    address.lower(),
                    v5,
                    f"{name} in the legacy table is a V5 address; the V1 ABI cannot call it",
                )


if __name__ == "__main__":
    unittest.main()
