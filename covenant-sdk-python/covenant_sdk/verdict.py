"""Read the escrow's verdict record in whichever shape the proxy answers.

``getVerdict`` returns a struct that grew a ``signer`` field in a521864, which is
queued behind Safe nonce 7. The escrow deployed on Base Sepolia today answers five
words - score, issuedAt, nonce, deliverableHash, threshold - and the queued
implementation answers six, the last being the signer.

A shipped ABI can only describe one of them: against the live proxy a six-field
ABI fails to decode before a single field is read, and a five-field one drops the
signer after the upgrade. The call is therefore made by hand and the raw return is
decoded here. A sixth word is the signer; ``None`` means the escrow does not record
one yet, and the zero address means it does and the verdict predates the field.

This module deliberately imports nothing from web3: the decode is testable without
a node, a chain or a client.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Union

GET_VERDICT_SELECTOR = "0x33f3e74b"  # keccak256("getVerdict(uint256)")[:4]
_BASE_WORDS = 5
_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"


class NotAVerdictRecord(ValueError):
    """Raised when a return value is too short to be a verdict record."""


def encode_get_verdict(task_id: int) -> str:
    """Calldata for ``getVerdict(uint256)``, built without an ABI."""
    return GET_VERDICT_SELECTOR + format(int(task_id), "064x")


def decode_verdict_record(raw: Union[str, bytes]) -> Dict[str, Any]:
    """Decode a raw ``getVerdict`` return value in either arity.

    Five words are required; a sixth is the signer. Anything shorter is refused
    rather than padded with zeroes, because a padded record reads as a failing
    verdict on a task that may have none.
    """
    if isinstance(raw, (bytes, bytearray)):
        body = bytes(raw).hex()
    else:
        body = raw[2:] if raw.startswith("0x") else raw

    # A body that is not a whole number of words is truncated or corrupted, and
    # rounding it down would read a six-word return missing half a word as the
    # five-word shape with no signer - the one case that cannot be told from a
    # healthy pre-upgrade proxy.
    if len(body) % 64 != 0:
        raise NotAVerdictRecord(
            "getVerdict returned a body of %d hex characters, which is not a whole number of words"
            % len(body)
        )

    words = len(body) // 64
    if words < _BASE_WORDS:
        raise NotAVerdictRecord(
            "getVerdict returned %d word(s), expected at least %d: this is not a verdict record"
            % (words, _BASE_WORDS)
        )

    def word(index: int) -> int:
        return int(body[index * 64 : (index + 1) * 64], 16)

    signer: Optional[str] = None
    if words > _BASE_WORDS:
        sixth = body[_BASE_WORDS * 64 : (_BASE_WORDS + 1) * 64]
        # An address word carries zeros in its high 12 bytes. Anything else there is
        # not an address, and reading the low 20 bytes anyway would invent a signer.
        if sixth[:24] != "0" * 24:
            raise NotAVerdictRecord(
                "getVerdict returned a sixth word whose high 12 bytes are not zero: "
                "that is not a signer address"
            )
        signer = "0x" + sixth[24:]

    # Widths are checked here because Python integers have none. A garbage-high score
    # matters beyond tidiness: the auto-verifier keeps a recorded verdict when it is at
    # or above the bar, so an impossible score would stop it scoring rather than lower a
    # passing verdict.
    score = word(0)
    threshold = word(4)
    issued_at = word(1)
    if score > 100:
        raise NotAVerdictRecord(
            "getVerdict returned a score of %d, which is not a score out of 100" % score
        )
    if threshold > 100:
        raise NotAVerdictRecord(
            "getVerdict returned a threshold of %d, which is not a bar out of 100" % threshold
        )
    if issued_at >= 1 << 64:
        raise NotAVerdictRecord(
            "getVerdict returned issuedAt %d, which does not fit a uint64" % issued_at
        )

    return {
        "score": score,
        "issued_at": issued_at,
        "nonce": word(2),
        "deliverable_hash": "0x" + body[3 * 64 : 4 * 64],
        "threshold": threshold,
        "signer": signer,
    }


def get_verdict_record(w3: Any, escrow: str, task_id: int) -> Dict[str, Any]:
    """Read the verdict on record from whichever implementation is behind the proxy."""
    raw = w3.eth.call({"to": escrow, "data": encode_get_verdict(task_id)})
    if isinstance(raw, str):
        raw = bytes.fromhex(raw[2:] if raw.startswith("0x") else raw)
    return decode_verdict_record(raw)


def signer_or_zero(record: Dict[str, Any]) -> str:
    """The signer, or the zero address on an implementation that records none.

    Callers that need one field rather than three states use this; a zero signer is
    not a passing verdict on the upgraded contract, so it is not a safe default by
    accident, only by the contract's own rule.
    """
    return record["signer"] or _ZERO_ADDRESS


def verdict_fields(record: Dict[str, Any]) -> List[Any]:
    """The record in contract order, for callers that prefer positional access."""
    return [
        record["score"],
        record["issued_at"],
        record["nonce"],
        record["deliverable_hash"],
        record["threshold"],
        signer_or_zero(record),
    ]
