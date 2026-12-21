package lanequeue

import "testing"

// P0 no-18-cap acceptance (fail-first): the slot guardrail no longer has a
// default 18 ceiling and the 8 watermark does not floor the effective limit.
func TestNo18CapDefaultUnlimitedAndWatermarkNotFloor(t *testing.T) {
	def := DefaultSlotPolicy()
	if def.HardMax != 0 {
		t.Fatalf("default hard_max=%d, want 0 (unlimited)", def.HardMax)
	}
	if got := (SlotPolicy{Desired: 25}).Normalize().Effective(); got != 25 {
		t.Fatalf("desired 25 effective=%d, want 25 (no 18 cap)", got)
	}
	if got := (SlotPolicy{Desired: 1}).Normalize().Effective(); got != 1 {
		t.Fatalf("desired 1 effective=%d, want 1 (8 is a watermark, not a floor)", got)
	}
}
