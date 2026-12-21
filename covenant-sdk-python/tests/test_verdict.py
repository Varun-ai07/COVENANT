"""getVerdict, in both of the shapes the escrow answers with.

The struct grew a ``signer`` field in a521864, queued behind Safe nonce 7, so the
proxy returns five words today and six after it executes. The shipped ABI
describes six, so reading the live proxy through it fails to decode before a
single field is read. verdict.py reads the raw return instead; these checks pin
that, in both arities, without a node or a client.
"""

import json
import pathlib
import unittest

from covenant_sdk.verdict import (
    NotAVerdictRecord,
    decode_verdict_record,
    encode_get_verdict,
    signer_or_zero,
    verdict_fields,
)


def word(value: int) -> str:
    return format(value, "064x")


SIGNER = "7bce5baa1953295d207b26f4d78bec7dc9b931e0"

FIVE = "0x" + word(95) + word(1797781143) + word(1) + "01" + "4c" * 31 + word(70)
SIX = FIVE + SIGNER.rjust(64, "0")


class DecodeVerdictRecordTest(unittest.TestCase):
    def test_five_words_is_the_live_escrow_and_carries_no_signer(self):
        record = decode_verdict_record(FIVE)
        self.assertEqual(record["score"], 95)
        self.assertEqual(record["issued_at"], 1797781143)
        self.assertEqual(record["nonce"], 1)
        self.assertEqual(record["threshold"], 70)
        self.assertEqual(record["deliverable_hash"], "0x01" + "4c" * 31)
        self.assertIsNone(record["signer"])

    def test_six_words_is_the_queued_upgrade_and_carries_the_signer(self):
        record = decode_verdict_record(SIX)
        self.assertEqual(record["score"], 95)
        self.assertEqual(record["threshold"], 70)
        self.assertEqual(record["signer"], "0x" + SIGNER)

    def test_a_zero_signer_is_an_address_not_a_missing_field(self):
        record = decode_verdict_record(SIX[:-40] + "00" * 20)
        self.assertEqual(record["signer"], "0x0000000000000000000000000000000000000000")

    def test_a_short_return_is_refused_rather_than_padded(self):
        with self.assertRaises(NotAVerdictRecord):
            decode_verdict_record(FIVE[:-64])

    def test_bytes_and_hex_string_decode_the_same(self):
        self.assertEqual(decode_verdict_record(bytes.fromhex(FIVE[2:])), decode_verdict_record(FIVE))

    def test_signer_or_zero_collapses_the_third_state_for_callers_that_need_one(self):
        self.assertEqual(signer_or_zero(decode_verdict_record(SIX)), "0x" + SIGNER)
        self.assertEqual(
            signer_or_zero(decode_verdict_record(FIVE)),
            "0x0000000000000000000000000000000000000000",
        )

    def test_verdict_fields_are_in_contract_order(self):
        self.assertEqual(len(verdict_fields(decode_verdict_record(FIVE))), 6)

    def test_calldata_is_the_get_verdict_selector_and_the_task_id(self):
        self.assertEqual(encode_get_verdict(31), "0x33f3e74b" + word(31))


FIXTURES = pathlib.Path(__file__).resolve().parents[2] / "fixtures" / "verdict-records.json"


class SharedFixtureTest(unittest.TestCase):
    """The same cases the mcp, SDK and CLI suites run.

    The decode exists in four places because each package installs on its own; the
    fixture file is what keeps them from drifting apart on the cases that matter.
    """

    def setUp(self):
        with open(FIXTURES) as handle:
            self.cases = json.load(handle)["cases"]
        self.assertGreaterEqual(len(self.cases), 4)

    def test_every_shared_case_decodes_as_the_fixture_says(self):
        for case in self.cases:
            with self.subTest(case=case["name"]):
                if case.get("refused"):
                    with self.assertRaises(NotAVerdictRecord):
                        decode_verdict_record(case["raw"])
                    continue
                record = decode_verdict_record(case["raw"])
                expected = case["expect"]
                self.assertEqual(record["score"], expected["score"])
                self.assertEqual(str(record["issued_at"]), expected["issuedAt"])
                self.assertEqual(str(record["nonce"]), expected["nonce"])
                self.assertEqual(record["deliverable_hash"], expected["deliverableHash"])
                self.assertEqual(record["threshold"], expected["threshold"])
                self.assertEqual(record["signer"], expected["signer"])

    def test_the_fixture_covers_both_arities_and_a_refusal(self):
        names = {case["name"] for case in self.cases}
        self.assertIn("live-five-words", names)
        self.assertIn("queued-six-words", names)
        self.assertIn("queued-six-words-zero-signer", names)
        self.assertIn("short-return-refused", names)


if __name__ == "__main__":
    unittest.main()
