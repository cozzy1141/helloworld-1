package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// S4 wiring: flag-audit event-dispatch probe feeds real seedKnobs events
// through the dispatcher and prints the true-row log line.
func TestEventDispatchProbeReport(t *testing.T) {
	line := eventDispatchProbeReport()
	if !strings.HasPrefix(line, "event_dispatch delivered=") {
		t.Fatalf("line=%q want event_dispatch delivered= prefix", line)
	}
	var ids []int
	if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "event_dispatch delivered=")), &ids); err != nil {
		t.Fatalf("parse delivered: %v line=%q", err, line)
	}
	// 5 delete-candidate knobs are P0 direct (ids 1-5), all 11 knobs batch.
	if len(ids) != 16 {
		t.Fatalf("delivered=%v len=%d want 16", ids, len(ids))
	}
	want := []int{1, 2, 3, 4, 5, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11}
	for i, w := range want {
		if ids[i] != w {
			t.Fatalf("delivered=%v want %v", ids, want)
		}
	}
	for i := 0; i < 5; i++ {
		if ids[i] != i+1 {
			t.Fatalf("direct ids=%v want prefix [1 2 3 4 5]", ids)
		}
	}
}
