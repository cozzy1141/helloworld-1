package lanelledger

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Frozen acceptance (storage §2.3, 2026-12-24): production had 207 sessions
// stuck in blocked while reconcile wanted blocked->stalled every pass; the
// transition is illegal, so each pass appended illegal_transition rows
// (1,518,573 rows, ~390/min). Root fix chosen: stop-retry + terminal
// disposition, NOT legalizing blocked->stalled (blocked is an explicit
// failure/operator state, stronger than stalled; legalizing would only move
// the 207 to a non-terminal state forever and erase the blocked reason).
//
//   - blocked + quiet >= ZombieAfter  -> abandoned (legal, terminal),
//     disposition=abandon persisted, zero illegal_transition rows.
//   - blocked + quiet <  ZombieAfter  -> stays blocked (resumable via
//     blocked->running), reconcile must not retry the illegal demotion,
//     zero illegal_transition rows across passes.
//   - register-level blocked->stalled hints (queue mirror "unknown", any
//     caller) are ignored like the queued-demotion guard: no error, no row.
//   - PASS_TO_PASS: running + quiet still stalls; blocked->stalled stays
//     illegal in the transition table; other illegal transitions still
//     rejected (aggregating to one row per (session, from, to) once the
//     db-events repeat_count schema lands; see laneEventsAggregated).

func seedBlockedLane(t *testing.T, l *Ledger, id string, nowMS, quietMS int64) {
	t.Helper()
	ctx := context.Background()
	old := nowMS - quietMS
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: id, State: StateBlocked, ExternalID: "ext-" + id,
		CreatedAt: old, QueuedAt: old, DispatchedAt: old, UpdatedAt: old,
		FailureClass: "lease", LastError: "lease expired",
	}); err != nil {
		t.Fatalf("seed %s: %v", id, err)
	}
	if _, err := l.touchLane(ctx, id, func(x *Lane) error {
		x.HeartbeatBytes = 100
		x.HeartbeatMtime, x.LastProgressAt, x.HeartbeatAt = old, old, old
		x.FinishedAt, x.UpdatedAt = old, old
		return nil
	}); err != nil {
		t.Fatalf("touch %s: %v", id, err)
	}
}

// laneEventsAggregated reports whether the lane_events repeat_count
// aggregation (db-events package) has landed in this tree's schema.
// storage23 was authored on a tree that already had it; beta 10f37c3b
// does not yet. The storage23 invariant (zero illegal_transition growth
// for blocked lanes, other illegal transitions still rejected) is
// schema-independent: pre-aggregation every attempt is its own row, so
// repeats == rows; post-aggregation repeats is SUM(repeat_count). The
// aggregation shape itself is db-events' invariant, asserted here only
// when its schema is present so this test stays green on both sides of
// that landing without weakening the zero-growth checks.
func laneEventsAggregated(t *testing.T, l *Ledger) bool {
	t.Helper()
	rows, err := l.store.SQL().QueryContext(context.Background(), `PRAGMA table_info(lane_events)`)
	if err != nil {
		t.Fatalf("lane_events table_info: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull, pk int
		var dflt any
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &pk); err != nil {
			t.Fatalf("lane_events table_info scan: %v", err)
		}
		if name == "repeat_count" {
			return true
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("lane_events table_info rows: %v", err)
	}
	return false
}

func illegalRows(t *testing.T, l *Ledger, laneID string) (rows, repeats int64) {
	t.Helper()
	repeatsExpr := `COUNT(*)`
	if laneEventsAggregated(t, l) {
		repeatsExpr = `COALESCE(SUM(repeat_count),0)`
	}
	q := `SELECT COUNT(*), ` + repeatsExpr + ` FROM lane_events WHERE kind='illegal_transition'`
	args := []any{}
	if laneID != "" {
		q += ` AND lane_id=?`
		args = append(args, laneID)
	}
	if err := l.store.SQL().QueryRowContext(context.Background(), q, args...).Scan(&rows, &repeats); err != nil {
		t.Fatalf("illegal rows query: %v", err)
	}
	return rows, repeats
}

func reconcileOpts(dir string, now time.Time) ReconcileOptions {
	return ReconcileOptions{
		Now: now, TranscriptRoot: filepath.Join(dir, "transcripts"),
		InboxRoot:     filepath.Join(dir, "inbox"),
		SpawnAfter:    10 * time.Minute,
		StallAfter:    10 * time.Minute,
		ZombieAfter:   90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true,
		SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
}

func TestBlockedZombieTerminalNoIllegalGrowth(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.Now()
	nowMS := now.UnixMilli()
	l.opts.Now = func() time.Time { return now }
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	const n = 5 // stand-in for the 207 production sessions
	for i := 0; i < n; i++ {
		seedBlockedLane(t, l, fmt.Sprintf("lane-blocked-old-%d", i), nowMS, int64(3*time.Hour/time.Millisecond))
	}
	for pass := 0; pass < 3; pass++ {
		res, err := l.ReconcileLanes(ctx, reconcileOpts(dir, now))
		if err != nil {
			t.Fatalf("pass %d: %v", pass, err)
		}
		if len(res.Errors) != 0 {
			t.Fatalf("pass %d errors: %v", pass, res.Errors)
		}
		if rows, repeats := illegalRows(t, l, ""); rows != 0 || repeats != 0 {
			t.Fatalf("pass %d: illegal_transition rows=%d repeats=%d, want 0/0 (growth must be 0)", pass, rows, repeats)
		}
	}
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("lane-blocked-old-%d", i)
		lane, err := l.Get(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if lane.State != StateAbandoned || !isTerminalLaneState(lane.State) {
			t.Fatalf("%s state=%q, want terminal abandoned", id, lane.State)
		}
		if d, _ := lane.Evidence["disposition"].(string); d != "abandon" {
			t.Fatalf("%s disposition=%q, want abandon", id, d)
		}
	}
}

func TestBlockedYoungStaysBlockedNoRetry(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.Now()
	nowMS := now.UnixMilli()
	l.opts.Now = func() time.Time { return now }
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	// Quiet 30m: past StallAfter (10m), before ZombieAfter (90m).
	seedBlockedLane(t, l, "lane-blocked-young", nowMS, int64(30*time.Minute/time.Millisecond))
	for pass := 0; pass < 3; pass++ {
		if _, err := l.ReconcileLanes(ctx, reconcileOpts(dir, now)); err != nil {
			t.Fatalf("pass %d: %v", pass, err)
		}
		if rows, repeats := illegalRows(t, l, "lane-blocked-young"); rows != 0 || repeats != 0 {
			t.Fatalf("pass %d: illegal rows=%d repeats=%d, want 0/0", pass, rows, repeats)
		}
	}
	lane, err := l.Get(ctx, "lane-blocked-young")
	if err != nil {
		t.Fatal(err)
	}
	if lane.State != StateBlocked {
		t.Fatalf("young blocked state=%q, want blocked (resumable, not demoted/abandoned early)", lane.State)
	}
}

func TestRegisterBlockedToStalledHintIgnored(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	nowMS := time.Now().UnixMilli()
	seedBlockedLane(t, l, "lane-blocked-hint", nowMS, int64(time.Hour/time.Millisecond))
	for i := 0; i < 10; i++ {
		lane, err := l.Register(ctx, RegisterInput{LaneID: "lane-blocked-hint", State: StateStalled})
		if err != nil {
			t.Fatalf("hint %d: err=%v, want ignored no-op", i, err)
		}
		if lane.State != StateBlocked {
			t.Fatalf("hint %d: state=%q, want blocked", i, lane.State)
		}
	}
	if rows, repeats := illegalRows(t, l, "lane-blocked-hint"); rows != 0 || repeats != 0 {
		t.Fatalf("illegal rows=%d repeats=%d, want 0/0", rows, repeats)
	}
	if CanTransition(StateBlocked, StateStalled) {
		t.Fatal("blocked->stalled must stay illegal (not legalized)")
	}
	if !CanTransition(StateBlocked, StateAbandoned) || !CanTransition(StateBlocked, StateRunning) {
		t.Fatal("blocked->abandoned/running must stay legal")
	}
}

func TestBlockedFixPassToPass(t *testing.T) {
	l, dir := testLedger(t)
	ctx := context.Background()
	now := time.Now()
	nowMS := now.UnixMilli()
	l.opts.Now = func() time.Time { return now }
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	// running + quiet 30m still stalls.
	old := nowMS - int64(30*time.Minute/time.Millisecond)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-running-quiet", State: StateRunning, ExternalID: "ext-rq",
		CreatedAt: old, QueuedAt: old, DispatchedAt: old, UpdatedAt: old,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(ctx, "lane-running-quiet", func(x *Lane) error {
		x.HeartbeatBytes = 100
		x.HeartbeatMtime, x.LastProgressAt, x.HeartbeatAt = old, old, old
		x.UpdatedAt = old
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.ReconcileLanes(ctx, reconcileOpts(dir, now)); err != nil {
		t.Fatal(err)
	}
	lane, err := l.Get(ctx, "lane-running-quiet")
	if err != nil {
		t.Fatal(err)
	}
	if lane.State != StateStalled {
		t.Fatalf("running quiet state=%q, want stalled", lane.State)
	}
	// Other illegal transitions still rejected + aggregated to one row.
	if _, err := l.Register(ctx, RegisterInput{LaneID: "lane-settled", State: StateSettled, ExternalID: "ext-s"}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 7; i++ {
		if _, err := l.Register(ctx, RegisterInput{LaneID: "lane-settled", State: StateRunning}); err == nil {
			t.Fatalf("settled->running %d: want error", i)
		}
	}
	// Counter-only is the landed design (TestIllegalTransitionCounterOnly):
	// rejected transitions bump evidence counters, never audit rows, so
	// the aggregated 1-row/7-repeats shape must NOT appear here; the
	// repeat_count aggregation only collapses stock rows.
	rows, repeats := illegalRows(t, l, "lane-settled")
	if rows != 0 || repeats != 0 {
		t.Fatalf("settled illegal rows=%d repeats=%d, want 0/0 (counter only, no audit row)", rows, repeats)
	}
	settled, err := l.Get(ctx, "lane-settled")
	if err != nil {
		t.Fatal(err)
	}
	if n := evidenceInt64(settled.Evidence, "illegal_transition_count"); n != 7 {
		t.Fatalf("illegal_transition_count=%d, want 7", n)
	}
	if last := evidenceString(settled.Evidence, "illegal_transition_last"); last != "settled->running" {
		t.Fatalf("illegal_transition_last=%q, want settled->running", last)
	}
}
