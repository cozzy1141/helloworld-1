package bridgedb

import "testing"

// trunk-gate-9: the five owner tables must each have a named owner
// (no placeholder), so true-row collection has an accountable writer.
func TestOwnerTablesFiveNamed(t *testing.T) {
	want := map[string]string{
		"changes":         PipelineSourceOwner,
		"trains":          PipelineSourceOwner,
		"train_changes":   PipelineSourceOwner,
		"pipeline_events": PipelineSourceOwner,
		"gate_runs":       "trunk-gate",
	}
	got := OwnerTables()
	if len(got) != len(want) {
		t.Fatalf("OwnerTables len=%d want %d: %+v", len(got), len(want), got)
	}
	for _, e := range got {
		w, ok := want[e.Table]
		if !ok {
			t.Fatalf("unexpected table %q", e.Table)
		}
		if e.Owner == "" || e.Owner == "main-session" || e.Owner == "unknown" {
			t.Fatalf("table %s owner not named: %q", e.Table, e.Owner)
		}
		if e.Owner != w {
			t.Fatalf("table %s owner=%q want %q", e.Table, e.Owner, w)
		}
		delete(want, e.Table)
	}
	if len(want) != 0 {
		t.Fatalf("missing tables: %v", want)
	}
}
