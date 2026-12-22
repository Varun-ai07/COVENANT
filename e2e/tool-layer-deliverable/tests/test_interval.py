import pytest

from durationkit.interval import Interval, IntervalError, coverage, intersect, merge, subtract


def test_interval_is_half_open():
    span = Interval(0, 10)
    assert span.contains(0)
    assert span.contains(9)
    assert not span.contains(10)
    assert span.length == 10


def test_end_before_start_is_refused():
    with pytest.raises(IntervalError):
        Interval(10, 0)


def test_empty_interval_is_allowed_and_has_no_length():
    assert Interval(5, 5).length == 0


def test_bounds_must_be_integers():
    with pytest.raises(IntervalError):
        Interval(0.5, 2)  # type: ignore[arg-type]


def test_touching_intervals_do_not_overlap():
    assert not Interval(0, 10).overlaps(Interval(10, 20))
    assert Interval(0, 11).overlaps(Interval(10, 20))


def test_merge_combines_overlaps_and_touching_ranges():
    assert merge([Interval(0, 10), Interval(10, 20)]) == [Interval(0, 20)]
    assert merge([Interval(0, 5), Interval(4, 12)]) == [Interval(0, 12)]


def test_merge_keeps_gaps_apart_and_sorts():
    assert merge([Interval(30, 40), Interval(0, 10)]) == [Interval(0, 10), Interval(30, 40)]


def test_merge_refuses_foreign_objects():
    with pytest.raises(IntervalError):
        merge([(0, 10)])


def test_intersect_finds_the_shared_range():
    assert intersect([Interval(0, 10)], [Interval(5, 20)]) == [Interval(5, 10)]


def test_intersect_of_disjoint_ranges_is_empty():
    assert intersect([Interval(0, 10)], [Interval(10, 20)]) == []


def test_intersect_handles_several_holes():
    left = [Interval(0, 100)]
    right = [Interval(10, 20), Interval(30, 40)]
    assert intersect(left, right) == [Interval(10, 20), Interval(30, 40)]


def test_subtract_removes_a_middle_hole():
    assert subtract([Interval(0, 100)], [Interval(40, 60)]) == [
        Interval(0, 40),
        Interval(60, 100),
    ]


def test_subtract_leaves_a_range_untouched_when_the_hole_misses():
    assert subtract([Interval(0, 10)], [Interval(20, 30)]) == [Interval(0, 10)]


def test_subtract_can_empty_the_range():
    assert subtract([Interval(0, 10)], [Interval(0, 10)]) == []


def test_coverage_counts_overlaps_once():
    assert coverage([Interval(0, 10), Interval(5, 15), Interval(20, 30)]) == 25


def test_coverage_of_nothing_is_zero():
    assert coverage([]) == 0


def test_merge_and_subtract_compose():
    busy = merge([Interval(0, 5), Interval(5, 10), Interval(20, 25)])
    assert busy == [Interval(0, 10), Interval(20, 25)]
    assert subtract(busy, [Interval(3, 7)]) == [
        Interval(0, 3),
        Interval(7, 10),
        Interval(20, 25),
    ]
