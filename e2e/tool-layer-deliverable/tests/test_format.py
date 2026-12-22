import pytest

from durationkit.format import format_duration


def test_short_style_uses_compact_units():
    assert format_duration(9000) == "2h30m"
    assert format_duration(86400 + 4) == "1d4s"


def test_long_style_pluralises():
    assert format_duration(9000, style="long") == "2 hours 30 minutes"
    assert format_duration(3601, style="long") == "1 hour 1 second"


def test_singular_units_read_naturally():
    assert format_duration(86400, style="long") == "1 day"
    assert format_duration(60, style="long") == "1 minute"


def test_zero_renders_in_both_styles():
    assert format_duration(0) == "0s"
    assert format_duration(0, style="long") == "0 seconds"


def test_max_units_drops_the_remainder_instead_of_rounding():
    assert format_duration(3661, max_units=1) == "1h"
    assert format_duration(3661, max_units=2) == "1h1m"
    assert format_duration(3661, max_units=3) == "1h1m1s"


def test_negative_is_refused():
    with pytest.raises(ValueError):
        format_duration(-1)


def test_unknown_style_is_refused():
    with pytest.raises(ValueError):
        format_duration(60, style="verbose")


def test_max_units_must_be_positive():
    with pytest.raises(ValueError):
        format_duration(60, max_units=0)


def test_bool_is_not_seconds():
    with pytest.raises(TypeError):
        format_duration(True)  # type: ignore[arg-type]


def test_round_trip_through_parse():
    from durationkit.parse import parse_duration

    for seconds in (1, 59, 60, 3599, 3600, 86399, 86400, 90061):
        assert parse_duration(format_duration(seconds)) == seconds
