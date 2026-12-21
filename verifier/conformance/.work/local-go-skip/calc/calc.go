// Package calc does the arithmetic the ledger needs, with the rounding rules
// written down instead of left to whichever type happens to be in hand.
package calc

import (
	"errors"
	"math"
)

// ErrDivideByZero is returned instead of a NaN, so a caller has to decide.
var ErrDivideByZero = errors.New("calc: divide by zero")

// Money is an amount in minor units. Integers, because a ledger that adds
// floats drifts.
type Money int64

// Add sums two amounts.
func Add(a, b Money) Money { return a + b }

// Sub subtracts b from a.
func Sub(a, b Money) Money { return a - b }

// Mul scales an amount by a whole factor.
func Mul(a Money, factor int64) Money { return Money(int64(a) * factor) }

// Div divides an amount, rounding half away from zero.
func Div(a Money, by int64) (Money, error) {
	if by == 0 {
		return 0, ErrDivideByZero
	}
	q := float64(a) / float64(by)
	return Money(math.Round(q)), nil
}

// Split divides an amount into n shares and hands the remainder to the first
// shares, so the parts always add back to the whole.
func Split(a Money, n int) ([]Money, error) {
	if n <= 0 {
		return nil, errors.New("calc: split needs at least one share")
	}
	base := int64(a) / int64(n)
	rem := int64(a) % int64(n)
	out := make([]Money, n)
	for i := range out {
		out[i] = Money(base)
		if int64(i) < rem {
			out[i]++
		}
	}
	return out, nil
}

// Total sums a slice.
func Total(items []Money) Money {
	var sum Money
	for _, item := range items {
		sum += item
	}
	return sum
}

// Percent takes a whole percentage of an amount, rounding to the nearest unit.
func Percent(a Money, pct int64) Money {
	return Money(math.Round(float64(a) * float64(pct) / 100.0))
}

// Clamp holds an amount inside a floor and a ceiling. A floor above the ceiling
// is a caller mistake, reported rather than silently inverted.
func Clamp(a, floor, ceiling Money) (Money, error) {
	if floor > ceiling {
		return 0, errors.New("calc: floor above ceiling")
	}
	if a < floor {
		return floor, nil
	}
	if a > ceiling {
		return ceiling, nil
	}
	return a, nil
}

// Abs is the magnitude of an amount.
func Abs(a Money) Money {
	if a < 0 {
		return -a
	}
	return a
}
