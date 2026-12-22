"""Parse human and ISO-8601 duration strings into whole seconds."""

from __future__ import annotations

import re

__all__ = ["DurationError", "parse_duration"]

_UNIT_SECONDS = {
    "d": 86_400,
    "h": 3_600,
    "m": 60,
    "s": 1,
}

_UNIT_ORDER = ["d", "h", "m", "s"]

_COMPACT = re.compile(r"^(?:(?P<value>\d+)(?P<unit>[dhms]))+$")
_PIECE = re.compile(r"(?P<value>\d+)(?P<unit>[dhms])")
_ISO = re.compile(
    r"^P(?:(?P<days>\d+)D)?(?:T(?:(?P<hours>\d+)H)?(?:(?P<minutes>\d+)M)?(?:(?P<seconds>\d+)S)?)?$"
)


class DurationError(ValueError):
    """Raised when a duration string cannot be read."""


def _check_units_are_ordered(pieces: list[tuple[int, str]]) -> None:
    """A duration reads largest unit first: 1h30m, never 30m1h."""
    positions = [_UNIT_ORDER.index(unit) for _, unit in pieces]
    if positions != sorted(positions):
        raise DurationError("units must run from largest to smallest")
    if len(set(unit for _, unit in pieces)) != len(pieces):
        raise DurationError("a unit may appear only once")


def _parse_compact(text: str) -> int:
    if not _COMPACT.match(text):
        raise DurationError(f"not a duration: {text!r}")
    pieces = [(int(value), unit) for value, unit in _PIECE.findall(text)]
    _check_units_are_ordered(pieces)
    return sum(value * _UNIT_SECONDS[unit] for value, unit in pieces)


def _parse_iso(text: str) -> int:
    match = _ISO.match(text)
    if not match:
        raise DurationError(f"not an ISO-8601 duration: {text!r}")
    parts = {name: int(raw) for name, raw in match.groupdict().items() if raw is not None}
    if not parts:
        raise DurationError("an ISO-8601 duration needs at least one field")
    return (
        parts.get("days", 0) * _UNIT_SECONDS["d"]
        + parts.get("hours", 0) * _UNIT_SECONDS["h"]
        + parts.get("minutes", 0) * _UNIT_SECONDS["m"]
        + parts.get("seconds", 0) * _UNIT_SECONDS["s"]
    )


def parse_duration(text: str) -> int:
    """Return the number of seconds a duration string names.

    Two shapes are accepted: the compact form (``"2d3h"``, ``"90s"``) and the
    ISO-8601 form (``"P2DT3H"``). Anything else, including a bare number, is
    refused rather than guessed at: a duration without a unit is ambiguous and
    guessing minutes where the caller meant seconds silently moves money.
    """
    if not isinstance(text, str):
        raise DurationError(f"expected a string, got {type(text).__name__}")
    stripped = text.strip()
    if not stripped:
        raise DurationError("empty duration")
    if stripped.startswith("P"):
        seconds = _parse_iso(stripped)
    else:
        seconds = _parse_compact(stripped)
    if seconds <= 0:
        raise DurationError("a duration must be positive")
    return seconds
