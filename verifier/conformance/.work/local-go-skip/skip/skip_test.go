package skip

import "testing"

func TestNotYet(t *testing.T) {
	t.Skip("not written yet")
	if Nothing() != 0 {
		t.Errorf("Nothing() = %d, want 0", Nothing())
	}
}
