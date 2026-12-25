package lanelledger

import (
	"context"
	"testing"
)

// Frozen acceptance: same lane, same illegal_transition condition triggered
// 100 times must aggregate to 1 row with repeat_count=100.
func TestLaneEventAggregateIllegalTransition100(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	for i := 0; i < 100; i++ {
		if _, err := l.AppendLaneEvent(ctx, LaneEvent{
			LaneID: "lane-agg", Kind: "illegal_transition",
			FromState: "settled", ToState: "running", Source: "reconcile",
			Reason: "illegal", CreatedAt: 1000 + int64(i),
		}); err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}
	var rows, count, first, last int64
	err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(SUM(repeat_count),0), COALESCE(MIN(first_seen),0), COALESCE(MAX(last_seen),0)
		 FROM lane_events WHERE lane_id='lane-agg' AND kind='illegal_transition'`).
		Scan(&rows, &count, &first, &last)
	if err != nil {
		t.Fatalf("query aggregate: %v", err)
	}
	if rows != 1 || count != 100 || first != 1000 || last != 1099 {
		t.Fatalf("rows=%d count=%d first=%d last=%d, want 1/100/1000/1099", rows, count, first, last)
	}
	// Non-aggregate kinds stay append-only.
	for i := 0; i < 3; i++ {
		if _, err := l.AppendLaneEvent(ctx, LaneEvent{
			LaneID: "lane-agg", Kind: "disposition", CreatedAt: 2000 + int64(i),
		}); err != nil {
			t.Fatalf("append disposition: %v", err)
		}
	}
	evs, err := l.ListLaneEvents(ctx, "lane-agg", 100)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(evs) != 4 {
		t.Fatalf("list len=%d want 4 (1 aggregate + 3 disposition)", len(evs))
	}
	for _, e := range evs {
		if e.Kind == "illegal_transition" && e.RepeatCount != 100 {
			t.Fatalf("listed repeat_count=%d want 100", e.RepeatCount)
		}
	}
}
