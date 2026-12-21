package stats

import (
	"testing"

	"example.com/ledger/calc"
)

func TestSeriesSummary(t *testing.T) {
	s := New("q1", 100, 200, 300, 400)
	if got := s.Sum(); got != 1000 {
		t.Errorf("Sum = %d, want 1000", got)
	}
	if got := s.Mean(); got != 250 {
		t.Errorf("Mean = %d, want 250", got)
	}
	if got := s.Max(); got != 400 {
		t.Errorf("Max = %d, want 400", got)
	}
	if got := s.Min(); got != 100 {
		t.Errorf("Min = %d, want 100", got)
	}
}

func TestEmptySeries(t *testing.T) {
	s := New("empty")
	if got := s.Sum(); got != 0 {
		t.Errorf("Sum of an empty series = %d, want 0", got)
	}
	if got := s.Mean(); got != 0 {
		t.Errorf("Mean of an empty series = %d, want 0", got)
	}
	if got := s.Max(); got != 0 {
		t.Errorf("Max of an empty series = %d, want 0", got)
	}
}

func TestBucket(t *testing.T) {
	s := New("spread", 0, 100, 200, 300)
	b := s.Bucket()
	if b[0] != 1 || b[1] != 1 || b[2] != 1 || b[3] != 1 {
		t.Errorf("Bucket = %v, want one in each quarter", b)
	}
	flat := New("flat", 50, 50)
	if fb := flat.Bucket(); fb[0] != 2 {
		t.Errorf("Bucket of a flat series = %v, want both in the first quarter", fb)
	}
	if got := calc.Add(1, 1); got != 2 {
		t.Errorf("calc.Add(1, 1) = %d, want 2", got)
	}
}
