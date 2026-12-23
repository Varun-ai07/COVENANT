// Package stats keeps the running numbers the report is built from.
package stats

import "example.com/ledger/calc"

// Series is a named list of amounts.
type Series struct {
	Name  string
	Items []calc.Money
}

// New builds a series from the amounts it is given.
func New(name string, items ...calc.Money) Series {
	return Series{Name: name, Items: items}
}

// Sum is the series total.
func (s Series) Sum() calc.Money { return calc.Total(s.Items) }

// Mean is the total over the count, rounded, and zero for an empty series.
func (s Series) Mean() calc.Money {
	if len(s.Items) == 0 {
		return 0
	}
	mean, err := calc.Div(s.Sum(), int64(len(s.Items)))
	if err != nil {
		return 0
	}
	return mean
}

// Max is the largest amount, and zero for an empty series.
func (s Series) Max() calc.Money {
	if len(s.Items) == 0 {
		return 0
	}
	best := s.Items[0]
	for _, item := range s.Items[1:] {
		if item > best {
			best = item
		}
	}
	return best
}

// Min is the smallest amount, and zero for an empty series.
func (s Series) Min() calc.Money {
	if len(s.Items) == 0 {
		return 0
	}
	worst := s.Items[0]
	for _, item := range s.Items[1:] {
		if item < worst {
			worst = item
		}
	}
	return worst
}

// Bucket counts the amounts that fall in each quarter of the range.
func (s Series) Bucket() [4]int {
	var out [4]int
	if len(s.Items) == 0 {
		return out
	}
	lo, hi := s.Min(), s.Max()
	if lo == hi {
		out[0] = len(s.Items)
		return out
	}
	width := (hi - lo) / 4
	if width == 0 {
		width = 1
	}
	for _, item := range s.Items {
		slot := int((item - lo) / width)
		if slot > 3 {
			slot = 3
		}
		out[slot]++
	}
	return out
}
