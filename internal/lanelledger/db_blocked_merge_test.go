package lanelledger

import (
	"context"
	"testing"
	"time"
)

// Merged acceptance for db-events (aggregate upsert) + blocked-stalled
// (stop-retry/terminal/circuit breaker). Written fail-first against the
// pre-merge baseline using only baseline APIs + raw SQL, so the red run is
// behavioural, not a compile error.

// Aggregate: 100 identical illegal_transition appends collapse to 1 row
// carrying repeat_count=100 (db-events segment of events.go).
func TestDBBlockedMergeAggregate100(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	for i := 0; i < 100; i++ {
		if _, err := l.AppendLaneEvent(ctx, LaneEvent{
			LaneID: "lane-merge-agg", Kind: "illegal_transition",
			FromState: "blocked", ToState: "stalled", Source: "reconcile",
			Reason: "illegal", CreatedAt: 1000 + int64(i),
		}); err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}
	var rows, count, first, last int64
	err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(SUM(repeat_count),0), COALESCE(MIN(first_seen),0), COALESCE(MAX(last_seen),0)
		 FROM lane_events WHERE lane_id='lane-merge-agg' AND kind='illegal_transition'`).
		Scan(&rows, &count, &first, &last)
	if err != nil {
		t.Fatalf("query aggregate (repeat_count columns missing?): %v", err)
	}
	if rows != 1 || count != 100 || first != 1000 || last != 1099 {
		t.Fatalf("rows=%d count=%d first=%d last=%d, want 1/100/1000/1099", rows, count, first, last)
	}
}

// Blocked: 100 reconcile rounds past the 90m zombie dwell reach a terminal
// state exactly once, illegal_transition rows <=1, original failure kept
// (blocked-stalled segment).
func TestDBBlockedMergeBlocked100RoundsTerminal(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	base := time.Now().Add(-3 * time.Hour)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-merge-blocked", State: StateBlocked, ExternalID: "ext-merge",
		FailureClass: "cred_blocked", LastError: "cred probe failed",
		CreatedAt: base.UnixMilli(), UpdatedAt: base.UnixMilli(),
		DispatchedAt: base.UnixMilli(), FinishedAt: base.UnixMilli(),
	}); err != nil {
		t.Fatalf("register blocked: %v", err)
	}
	now := base.Add(3 * time.Hour)
	for i := 0; i < 100; i++ {
		if _, err := l.ReconcileLanes(ctx, ReconcileOptions{
			Now: now, TranscriptRoot: dir, InboxRoot: dir,
			SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true,
			SkipCodegSync: true, DisableSettle: true, DisableEvaluate: true,
		}); err != nil {
			t.Fatalf("reconcile %d: %v", i, err)
		}
	}
	got, err := l.Get(ctx, "lane-merge-blocked")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if !isTerminalLaneState(got.State) {
		t.Fatalf("state=%q, want terminal after 100 reconcile rounds", got.State)
	}
	if got.FailureClass != "cred_blocked" {
		t.Fatalf("failure_class=%q, want cred_blocked preserved", got.FailureClass)
	}
	var illegal int64
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM lane_events WHERE lane_id='lane-merge-blocked' AND kind='illegal_transition'`).
		Scan(&illegal); err != nil {
		t.Fatalf("count illegal: %v", err)
	}
	if illegal > 1 {
		t.Fatalf("illegal_transition rows=%d after 100 rounds, want <=1", illegal)
	}
}

// Circuit breaker + aggregate interaction: at the per-session ceiling
// (10000 rows) derived kinds are dropped while essential kinds still
// record; aggregate kinds below the ceiling still upsert into one row.
func TestDBBlockedMergeCircuitBreaker(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	// Pre-fill 9998 derived rows in one statement (stock flood shape).
	if _, err := l.store.SQL().ExecContext(ctx, `
		WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n<9998)
		INSERT INTO lane_events(lane_id,kind,created_at)
		SELECT 'lane-merge-cap','disposition',1000+n FROM c`); err != nil {
		t.Fatalf("prefill: %v", err)
	}
	for i := 0; i < 5; i++ {
		if _, err := l.AppendLaneEvent(ctx, LaneEvent{LaneID: "lane-merge-cap", Kind: "disposition", CreatedAt: 20000 + int64(i)}); err != nil {
			t.Fatalf("derived append %d: %v", i, err)
		}
	}
	if _, err := l.AppendLaneEvent(ctx, LaneEvent{LaneID: "lane-merge-cap", Kind: "settled", CreatedAt: 30000}); err != nil {
		t.Fatalf("essential append: %v", err)
	}
	var total, derived, essential int64
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COUNT(*), SUM(kind='disposition'), SUM(kind='settled') FROM lane_events WHERE lane_id='lane-merge-cap'`).
		Scan(&total, &derived, &essential); err != nil {
		t.Fatalf("count: %v", err)
	}
	// 9998 prefill + 2 derived to reach ceiling 10000, rest dropped, +1 essential.
	if total != 10001 || derived != 10000 || essential != 1 {
		t.Fatalf("total=%d derived=%d essential=%d, want 10001/10000/1 (breaker at ceiling)", total, derived, essential)
	}
}
