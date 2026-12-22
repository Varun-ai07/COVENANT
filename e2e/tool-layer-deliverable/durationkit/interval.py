"""Half-open interval arithmetic over integer seconds."""

from __future__ import annotations

from dataclasses import dataclass

__all__ = ["Interval", "IntervalError", "merge", "intersect", "subtract", "coverage"]


class IntervalError(ValueError):
    """Raised when an interval is malformed."""


@dataclass(frozen=True, order=True)
class Interval:
    """A half-open range ``[start, end)``.

    Half-open is the whole point: two intervals that meet end to end
    (``[0, 10)`` and ``[10, 20)``) do not overlap, and a point in time belongs
    to exactly one of them. Closed intervals make both statements false.
    """

    start: int
    end: int

    def __post_init__(self) -> None:
        if not isinstance(self.start, int) or not isinstance(self.end, int):
            raise IntervalError("interval bounds must be integers")
        if self.end < self.start:
            raise IntervalError(f"interval end {self.end} precedes its start {self.start}")

    @property
    def length(self) -> int:
        return self.end - self.start

    def overlaps(self, other: "Interval") -> bool:
        return self.start < other.end and other.start < self.end

    def contains(self, point: int) -> bool:
        return self.start <= point < self.end

    def __str__(self) -> str:
        return f"[{self.start}, {self.end})"


def _coerce(items) -> list[Interval]:
    intervals = []
    for item in items:
        if not isinstance(item, Interval):
            raise IntervalError(f"expected Interval, got {type(item).__name__}")
        intervals.append(item)
    return intervals


def merge(items) -> list[Interval]:
    """Union the intervals, combining overlapping and touching ranges.

    The result is sorted and disjoint, so it can be compared with ``==`` and
    counted. Touching ranges are combined because the union of ``[0, 10)`` and
    ``[10, 20)`` is the single range ``[0, 20)``.
    """
    intervals = sorted(_coerce(items))
    merged: list[Interval] = []
    for interval in intervals:
        if merged and interval.start <= merged[-1].end:
            last = merged[-1]
            if interval.end > last.end:
                merged[-1] = Interval(last.start, interval.end)
            continue
        merged.append(interval)
    return merged


def intersect(left, right) -> list[Interval]:
    """Every sub-range covered by both sides, as a sorted disjoint list."""
    a = merge(left)
    b = merge(right)
    out: list[Interval] = []
    i = j = 0
    while i < len(a) and j < len(b):
        start = max(a[i].start, b[j].start)
        end = min(a[i].end, b[j].end)
        if start < end:
            out.append(Interval(start, end))
        if a[i].end <= b[j].end:
            i += 1
        else:
            j += 1
    return out


def subtract(left, right) -> list[Interval]:
    """The part of ``left`` that ``right`` does not cover."""
    keep: list[Interval] = []
    holes = merge(right)
    for interval in merge(left):
        cursor = interval.start
        for hole in holes:
            if hole.end <= cursor or hole.start >= interval.end:
                continue
            if hole.start > cursor:
                keep.append(Interval(cursor, min(hole.start, interval.end)))
            cursor = max(cursor, hole.end)
            if cursor >= interval.end:
                break
        if cursor < interval.end:
            keep.append(Interval(cursor, interval.end))
    return keep


def coverage(items) -> int:
    """Total seconds covered once, with overlaps counted a single time."""
    return sum(interval.length for interval in merge(items))
