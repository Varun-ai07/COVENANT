package calc

import "testing"

func TestAddAndSub(t *testing.T) {
	if got := Add(200, 300); got != 500 {
		t.Errorf("Add(200, 300) = %d, want 500", got)
	}
	if got := Sub(500, 200); got != 300 {
		t.Errorf("Sub(500, 200) = %d, want 300", got)
	}
	if got := Mul(250, 4); got != 1000 {
		t.Errorf("Mul(250, 4) = %d, want 1000", got)
	}
}

func TestDivRounds(t *testing.T) {
	got, err := Div(1000, 3)
	if err != nil {
		t.Fatalf("Div(1000, 3) returned %v", err)
	}
	if got != 333 {
		t.Errorf("Div(1000, 3) = %d, want 333", got)
	}
	if _, err := Div(1, 0); err == nil {
		t.Errorf("Div(1, 0) returned no error")
	}
}

func TestSplitAddsBack(t *testing.T) {
	parts, err := Split(1000, 3)
	if err != nil {
		t.Fatalf("Split(1000, 3) returned %v", err)
	}
	if len(parts) != 3 {
		t.Errorf("Split(1000, 3) made %d parts, want 3", len(parts))
	}
	if Total(parts) != 1000 {
		t.Errorf("Split(1000, 3) parts sum to %d, want 1000", Total(parts))
	}
	if parts[0] != 334 {
		t.Errorf("first part = %d, want the remainder in it (334)", parts[0])
	}
}

func TestPercentAndClamp(t *testing.T) {
	if got := Percent(1000, 25); got != 250 {
		t.Errorf("Percent(1000, 25) = %d, want 250", got)
	}
	if got, _ := Clamp(5000, 0, 4000); got != 4000 {
		t.Errorf("Clamp above the ceiling = %d, want 4000", got)
	}
	if got, _ := Clamp(-5, 0, 4000); got != 0 {
		t.Errorf("Clamp below the floor = %d, want 0", got)
	}
	if _, err := Clamp(1, 10, 5); err == nil {
		t.Errorf("Clamp with a floor above the ceiling returned no error")
	}
	if got := Abs(-7); got != 7 {
		t.Errorf("Abs(-7) = %d, want 7", got)
	}
}
