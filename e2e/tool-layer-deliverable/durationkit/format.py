"""Render whole seconds as a duration string."""

from __future__ import annotations

__all__ = ["format_duration"]

_UNITS = (
    ("d", "day", 86_400),
    ("h", "hour", 3_600),
    ("m", "minute", 60),
    ("s", "second", 1),
)

_STYLES = ("short", "long")


def format_duration(seconds: int, style: str = "short", max_units: int | None = None) -> str:
    """Render ``seconds`` as a duration string.

    ``style`` picks the unit labels: ``"short"`` gives ``1d2h``, ``"long"`` gives
    ``1 day 2 hours``. ``max_units`` keeps only the largest units, which is what
    a human wants when a number is shown next to a clock; the remainder is
    dropped rather than rounded, so a formatter never invents time that has not
    passed.
    """
    if not isinstance(seconds, int) or isinstance(seconds, bool):
        raise TypeError(f"seconds must be an int, got {type(seconds).__name__}")
    if seconds < 0:
        raise ValueError("a duration cannot be negative")
    if style not in _STYLES:
        raise ValueError(f"style must be one of {_STYLES}, got {style!r}")
    if max_units is not None and max_units < 1:
        raise ValueError("max_units must be at least 1")
    if seconds == 0:
        return "0s" if style == "short" else "0 seconds"

    remaining = seconds
    parts: list[tuple[str, str, int]] = []
    for short, long, size in _UNITS:
        if remaining >= size:
            count, remaining = divmod(remaining, size)
            parts.append((short, long, count))
        if max_units is not None and len(parts) == max_units:
            break

    if style == "short":
        return "".join(f"{count}{short}" for short, _, count in parts)
    return " ".join(f"{count} {long}{'' if count == 1 else 's'}" for _, long, count in parts)
