import pytest

from durationkit.parse import DurationError, parse_duration


@pytest.mark.parametrize(
    "text,expected",
    [
        ("1s", 1),
        ("90s", 90),
        ("2m", 120),
        ("1h", 3600),
        ("1d", 86400),
        ("1d2h3m4s", 86400 + 7200 + 180 + 4),
        ("2h30m", 9000),
        ("P1D", 86400),
        ("PT1H", 3600),
        ("P1DT2H3M4S", 86400 + 7200 + 180 + 4),
        (" 45s ", 45),
    ],
)
def test_parses_known_durations(text, expected):
    assert parse_duration(text) == expected


@pytest.mark.parametrize("text", ["", "   ", "10", "1x", "h1", "1h1h", "30m1h", "P", "PT", "-5s"])
def test_refuses_what_it_cannot_read(text):
    with pytest.raises(DurationError):
        parse_duration(text)


def test_refuses_non_strings():
    with pytest.raises(DurationError):
        parse_duration(60)  # type: ignore[arg-type]


def test_zero_is_not_a_duration():
    with pytest.raises(DurationError):
        parse_duration("0s")


def test_units_must_run_largest_first():
    with pytest.raises(DurationError) as caught:
        parse_duration("5m2h")
    assert "largest" in str(caught.value)


def test_repeated_unit_is_refused():
    with pytest.raises(DurationError):
        parse_duration("1h1h")


def test_day_and_hour_do_not_collide():
    assert parse_duration("1d1h") == 90000
    with pytest.raises(DurationError):
        parse_duration("1h1d")
