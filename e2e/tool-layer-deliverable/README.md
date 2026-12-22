# durationkit

Dependency-free duration parsing, formatting and half-open interval arithmetic.

```python
from durationkit import parse_duration, format_duration, Interval, coverage

parse_duration("1d2h")            # 93600
format_duration(93600, "long")    # "1 day 2 hours"
coverage([Interval(0, 10), Interval(5, 15)])   # 15
```

Intervals are half-open: `[start, end)`. Two intervals that meet end to end do
not overlap, and a point belongs to exactly one of them.

Run the tests with `python -m pytest`.
