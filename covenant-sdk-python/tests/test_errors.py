"""Tests for the SDK's failure classification.

Run with:  python -m unittest discover -s covenant-sdk-python/tests -v

The package __init__ imports web3, which this suite must not need: it loads
covenant_sdk/errors.py by path so the classification can be checked on a machine
with nothing installed.
"""

from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).resolve().parent.parent / "covenant_sdk" / "errors.py"
_spec = importlib.util.spec_from_file_location("covenant_errors", MODULE_PATH)
errors = importlib.util.module_from_spec(_spec)
assert _spec and _spec.loader
_spec.loader.exec_module(errors)


class DescribeTests(unittest.TestCase):
    def test_unreachable_rpc_is_retryable_network(self):
        message, fix, retryable = errors.describe(ConnectionError("Connection refused"))
        self.assertIn("Cannot reach the RPC", message)
        self.assertTrue(retryable)
        self.assertIn("RPC_URL", fix)

    def test_timeout_is_retryable_network(self):
        message, _, retryable = errors.describe(TimeoutError("request timed out"))
        self.assertIn("Cannot reach the RPC", message)
        self.assertTrue(retryable)

    def test_missing_contract_is_config_not_network(self):
        message, _, retryable = errors.describe(Exception('returned no data ("0x")'))
        self.assertIn("No COVENANT contract", message)
        self.assertFalse(retryable)

    def test_wrong_chain_is_config(self):
        message, _, retryable = errors.describe(
            Exception("chain id 31337 does not match the expected chain id 84532")
        )
        self.assertIn("No COVENANT contract", message)
        self.assertFalse(retryable)

    def test_stale_abi_is_config(self):
        message, _, retryable = errors.describe(Exception("function submitVerdict not found in ABI"))
        self.assertIn("No COVENANT contract", message)
        self.assertFalse(retryable)

    def test_bad_task_id_is_input(self):
        message, _, retryable = errors.describe(ValueError("invalid literal for int() with base 10: 'abc'"))
        self.assertIn("malformed", message)
        self.assertFalse(retryable)

    def test_unknown_failure_keeps_its_own_text(self):
        message, fix, _ = errors.describe(RuntimeError("something odd"))
        self.assertIn("failed", message)
        self.assertTrue(fix)


class ErrorTypeTests(unittest.TestCase):
    def test_each_kind_carries_its_exit_code(self):
        self.assertEqual(errors.CovenantInputError("x").exit_code, 2)
        self.assertEqual(errors.CovenantNetworkError("x").exit_code, 3)
        self.assertEqual(errors.CovenantConfigError("x").exit_code, 4)
        self.assertEqual(errors.CovenantContractError("x").exit_code, 1)
        self.assertTrue(errors.CovenantNetworkError("x").retryable)
        self.assertFalse(errors.CovenantConfigError("x").retryable)

    def test_to_covenant_error_picks_the_right_subclass(self):
        self.assertIsInstance(errors.to_covenant_error(ConnectionError("refused")), errors.CovenantNetworkError)
        self.assertIsInstance(errors.to_covenant_error(Exception('returned no data ("0x")')), errors.CovenantConfigError)
        self.assertIsInstance(errors.to_covenant_error(ValueError("invalid literal for int()")), errors.CovenantInputError)
        self.assertIsInstance(errors.to_covenant_error(RuntimeError("boom")), errors.CovenantContractError)

    def test_a_covenant_error_is_not_rewrapped(self):
        original = errors.CovenantConfigError("already classified")
        self.assertIs(errors.to_covenant_error(original), original)

    def test_str_is_readable_and_has_no_stack(self):
        rendered = str(errors.CovenantNetworkError("Cannot reach the RPC.", fix="Start the node."))
        self.assertIn("Cannot reach the RPC.", rendered)
        self.assertIn("fix:", rendered)
        self.assertNotIn("Traceback", rendered)


class TranslateTests(unittest.TestCase):
    def test_public_methods_translate_and_private_ones_do_not(self):
        class Client:
            def get_task(self, task_id):
                raise ConnectionError("Connection refused")

            def _internal(self):
                raise ConnectionError("Connection refused")

        errors.translate_errors(Client)
        with self.assertRaises(errors.CovenantNetworkError):
            Client().get_task(1)
        with self.assertRaises(ConnectionError):
            Client()._internal()

    def test_arguments_and_return_values_pass_through(self):
        class Client:
            def echo(self, value, extra=None):
                return (value, extra)

        errors.translate_errors(Client)
        self.assertEqual(Client().echo(1, extra=2), (1, 2))

    def test_keyboard_interrupt_is_not_swallowed(self):
        class Client:
            def stop(self):
                raise KeyboardInterrupt()

        errors.translate_errors(Client)
        with self.assertRaises(KeyboardInterrupt):
            Client().stop()


if __name__ == "__main__":
    unittest.main()
