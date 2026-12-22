"""Small, dependency-free duration parsing and interval arithmetic."""

from .parse import DurationError, parse_duration
from .format import format_duration
from .interval import Interval, IntervalError, merge, intersect, subtract, coverage

__all__ = [
    "DurationError",
    "parse_duration",
    "format_duration",
    "Interval",
    "IntervalError",
    "merge",
    "intersect",
    "subtract",
    "coverage",
]
