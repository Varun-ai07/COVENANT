"""Client-side failures for the COVENANT Python SDK.

A chain call can fail for reasons that have nothing to do with the contract: the
node is down, the RPC serves another chain than the addresses belong to, no
contract sits at the configured address, the bundled ABI is older than the
deployment, the task id is not a uint256, or the node never answers.

Those all used to surface as whatever the transport raised — a
``ConnectionError``, a ``web3`` exception, or a ``ValueError`` from an int cast —
which tells the caller nothing about whether to retry, fix the config, or fix the
request. Every failure is now a ``CovenantError`` with a readable message, a
``retryable`` flag and an ``exit_code`` a script can branch on:

    0  success
    1  the call failed for a reason this module cannot classify
    2  the request was malformed (bad task id, missing argument)
    3  the network, the RPC or a timeout: worth retrying
    4  configuration: no contract at the address, wrong chain, stale ABI

Only the standard library is used here, so importing this module never needs
web3 and the classification can be tested on its own.
"""

from __future__ import annotations

import functools
import re
from typing import Any, Callable, Tuple, Type, TypeVar

__all__ = [
    "CovenantError",
    "CovenantInputError",
    "CovenantNetworkError",
    "CovenantConfigError",
    "CovenantContractError",
    "describe",
    "to_covenant_error",
    "translate_errors",
    "EXIT_OK",
    "EXIT_FAILED",
    "EXIT_INPUT",
    "EXIT_NETWORK",
    "EXIT_CONFIG",
]

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_INPUT = 2
EXIT_NETWORK = 3
EXIT_CONFIG = 4


class CovenantError(Exception):
    """A failure the caller can act on: what happened, what to do, how to exit."""

    exit_code = EXIT_FAILED
    retryable = False

    def __init__(self, message: str, fix: str = "", cause: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.fix = fix
        self.cause = cause

    def __str__(self) -> str:
        parts = [self.message]
        if self.cause:
            parts.append(f"  cause: {self.cause}")
        if self.fix:
            parts.append(f"  fix:   {self.fix}")
        return "\n".join(parts)


class CovenantInputError(CovenantError):
    """The request itself was malformed. Nothing was sent."""

    exit_code = EXIT_INPUT


class CovenantNetworkError(CovenantError):
    """The node could not be reached or did not answer. Retryable."""

    exit_code = EXIT_NETWORK
    retryable = True


class CovenantConfigError(CovenantError):
    """The SDK and the chain disagree about where the contracts are."""

    exit_code = EXIT_CONFIG


class CovenantContractError(CovenantError):
    """The contract refused the call, or the failure is unclassified."""

    exit_code = EXIT_FAILED


_NETWORK = re.compile(
    r"connection refused|connection reset|connection aborted|timed out|timeout|"
    r"max retries exceeded|name or service not known|temporary failure in name resolution|"
    r"network is unreachable|failed to establish a new connection|no route to host|"
    r"sslerror|remote end closed connection",
    re.IGNORECASE,
)
_CONFIG = re.compile(
    r"returned no data|no contract|has no code|code is 0x|"
    r"chain id.*(mismatch|does not match)|different chain|"
    r"abi.*(not found|missing|does not contain)|function .* not found",
    re.IGNORECASE,
)
_INPUT = re.compile(
    r"invalid literal for int|not a valid int|cannot convert .* to int|"
    r"task[_ ]?id must be|negative",
    re.IGNORECASE,
)
_REVERT = re.compile(r"revert|execution reverted|insufficient funds", re.IGNORECASE)


def describe(error: BaseException) -> Tuple[str, str, bool]:
    """(message, fix, retryable) for any exception the SDK can raise."""
    raw = f"{type(error).__name__}: {error}"

    # The transport's own exception types are the most reliable signal: a
    # ConnectionError raised by requests carries "refused" in the text far more
    # often than the phrase "connection refused".
    if isinstance(error, (ConnectionError, TimeoutError)):
        return (
            "Cannot reach the RPC.",
            "Check that RPC_URL is reachable from this machine (a local node has to be "
            "running), then retry.",
            True,
        )

    if _NETWORK.search(raw):
        return (
            "Cannot reach the RPC.",
            "Check that RPC_URL is reachable from this machine (a local node has to be "
            "running), then retry.",
            True,
        )
    if _CONFIG.search(raw):
        return (
            "No COVENANT contract answered at the configured address, or the SDK and the "
            "chain disagree about the deployment.",
            "RPC_URL and the contract addresses must belong to the same network, and the "
            "bundled ABI must match the deployment.",
            False,
        )
    if _INPUT.search(raw):
        return (
            "The request was malformed.",
            "Pass ids as plain integers within uint256 and addresses as full 0x values.",
            False,
        )
    if _REVERT.search(raw):
        return ("The contract refused the call.", "Check the arguments and the task status.", False)
    return ("The call failed.", "Check the parameters and the wallet balance.", False)


def to_covenant_error(error: BaseException) -> CovenantError:
    """Wrap any exception in the CovenantError subclass its cause deserves."""
    if isinstance(error, CovenantError):
        return error

    message, fix, retryable = describe(error)
    cause = f"{type(error).__name__}: {error}"
    if retryable:
        return CovenantNetworkError(message, fix=fix, cause=cause)
    if _CONFIG.search(cause):
        return CovenantConfigError(message, fix=fix, cause=cause)
    if _INPUT.search(cause):
        return CovenantInputError(message, fix=fix, cause=cause)
    return CovenantContractError(message, fix=fix, cause=cause)


T = TypeVar("T", bound=Type[Any])


def translate_errors(cls: T) -> T:
    """Wrap every public method so failures arrive as CovenantError.

    Applied to the SDK classes at import time: the alternative is a try/except in
    each of the ~60 public methods, which is where the inconsistencies come from
    in the first place. Dunder and private methods are left alone.
    """

    for name in dir(cls):
        if name.startswith("_"):
            continue
        attribute = getattr(cls, name, None)
        if not callable(attribute) or isinstance(attribute, type):
            continue
        setattr(cls, name, _wrap(attribute))
    return cls


def _wrap(function: Callable[..., Any]) -> Callable[..., Any]:
    @functools.wraps(function)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return function(*args, **kwargs)
        except CovenantError:
            raise
        except BaseException as error:  # noqa: BLE001 - the point is to classify everything
            if isinstance(error, (KeyboardInterrupt, SystemExit)):
                raise
            raise to_covenant_error(error) from error

    return wrapper
