package lanelledger

import (
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/lanequeue"
)

// Regression: production lane_events grew ~400 illegal_transition rows/min
// because reconcile classified long-quiet blocked lanes as stall_zombie and
// tried blocked->stalled (illegal) every 60s pass, twice per pass
// (register + reconciler appends). Blocked is an explicit stopped-with-reason
// state; it must never be demoted to stalled, and after the zombie dwell it
// reaches the abandoned terminal state exactly once.
func TestBlockedReconcile100RoundsReachesTerminalOnce(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	base := time.Now().Add(-3 * time.Hour)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-blocked", State: StateBlocked, ExternalID: "ext-1",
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
	got, err := l.Get(ctx, "lane-blocked")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if !isTerminalLaneState(got.State) {
		t.Fatalf("state=%q, want terminal after 100 reconcile rounds", got.State)
	}
	if got.FailureClass != "cred_blocked" {
		t.Fatalf("failure_class=%q, want original cred_blocked preserved", got.FailureClass)
	}
	events, err := l.ListLaneEvents(ctx, "lane-blocked", 1000)
	if err != nil {
		t.Fatalf("events: %v", err)
	}
	illegal := 0
	for _, e := range events {
		if e.Kind == "illegal_transition" {
			illegal++
		}
	}
	if illegal > 1 {
		t.Fatalf("illegal_transition events=%d after 100 rounds, want <=1 (total events=%d)", illegal, len(events))
	}
}

func TestClassifyBlockedNeverWantsStalled(t *testing.T) {
	now := int64(1_000_000_000)
	opts := ReconcileOptions{StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute}
	lane := Lane{LaneID: "lane-b", State: StateBlocked, ExternalID: "ext",
		FailureClass: "cred_blocked", HeartbeatBytes: 100, DispatchedAt: now - int64(3*time.Hour/time.Millisecond)}
	// Fresh blocked (past stall, before zombie): stays blocked, no transition.
	class, _, want, _ := classifyLane(lane, lanequeue.TailEvidence{}, false, 100,
		int64(20*time.Minute/time.Millisecond), now, opts)
	if want == StateStalled {
		t.Fatalf("fresh blocked wants stalled (class=%q)", class)
	}
	// Silent tail must not demote blocked either.
	_, _, want, _ = classifyLane(lane, lanequeue.TailEvidence{
		Kind: "turn_end", HasTurnEnd: true, StopReason: "end_turn", HasTool: true, Silent: true,
	}, true, 100, int64(time.Minute/time.Millisecond), now, opts)
	if want == StateStalled {
		t.Fatal("silent blocked wants stalled")
	}
	// Past zombie dwell: terminal disposition, original failure preserved.
	class, _, want, failure := classifyLane(lane, lanequeue.TailEvidence{}, false, 100,
		int64(91*time.Minute/time.Millisecond), now, opts)
	if want != StateAbandoned {
		t.Fatalf("dwell-expired blocked class=%q want=%q, want abandoned", class, want)
	}
	if failure != "cred_blocked" {
		t.Fatalf("failure=%q, want cred_blocked preserved", failure)
	}
}

// XState unhandled semantics: illegal transitions only bump a counter on the
// lane row (conditions-style), never append audit rows.
func TestIllegalTransitionCounterOnly(t *testing.T) {
	l, _ := testLedger(t)
	ctx := t.Context()
	if _, err := l.Register(ctx, RegisterInput{LaneID: "lane-s", State: StateSettled}); err != nil {
		t.Fatalf("register settled: %v", err)
	}
	for i := 0; i < 10; i++ {
		if _, err := l.Register(ctx, RegisterInput{LaneID: "lane-s", State: StateRunning}); err == nil {
			t.Fatal("settled->running must be rejected")
		}
	}
	events, err := l.ListLaneEvents(ctx, "lane-s", 100)
	if err != nil {
		t.Fatalf("events: %v", err)
	}
	illegal := 0
	for _, e := range events {
		if e.Kind == "illegal_transition" {
			illegal++
		}
	}
	if illegal != 0 {
		t.Fatalf("illegal_transition rows=%d after 10 retries, want 0 (counter only)", illegal)
	}
	got, err := l.Get(ctx, "lane-s")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if n := evidenceInt64(got.Evidence, "illegal_transition_count"); n != 10 {
		t.Fatalf("illegal_transition_count=%d, want 10", n)
	}
	if last := evidenceString(got.Evidence, "illegal_transition_last"); last != "settled->running" {
		t.Fatalf("illegal_transition_last=%q", last)
	}
}

// Per-lane exponential backoff: a fresh blocked lane is not re-processed on
// every 60s pass; the second pass at the same instant is a backoff skip with
// no event rows.
func TestReconcileBackoffSkipsFreshBlocked(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	base := time.Now().Add(-20 * time.Minute)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-fresh-blocked", State: StateBlocked, ExternalID: "ext-2",
		FailureClass: "cred_blocked", CreatedAt: base.UnixMilli(),
		UpdatedAt: base.UnixMilli(), DispatchedAt: base.UnixMilli(), FinishedAt: base.UnixMilli(),
	}); err != nil {
		t.Fatalf("register: %v", err)
	}
	now := base.Add(20 * time.Minute)
	opts := ReconcileOptions{Now: now, TranscriptRoot: dir, InboxRoot: dir,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true,
		SkipCodegSync: true, DisableSettle: true, DisableEvaluate: true}
	if _, err := l.ReconcileLanes(ctx, opts); err != nil {
		t.Fatalf("pass1: %v", err)
	}
	res, err := l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatalf("pass2: %v", err)
	}
	found := false
	for _, r := range res.Rows {
		if r.LaneID == "lane-fresh-blocked" {
			found = true
			if r.Class != "blocked" || !strings.Contains(r.Reason, "backoff until") {
				t.Fatalf("pass2 class=%q reason=%q, want blocked + backoff skip", r.Class, r.Reason)
			}
		}
	}
	if !found {
		t.Fatal("lane missing from pass2 rows")
	}
	got, _ := l.Get(ctx, "lane-fresh-blocked")
	if got.State != StateBlocked {
		t.Fatalf("state=%q, want blocked (dwell not expired)", got.State)
	}
	if evidenceInt64(got.Evidence, "reconcile_backoff_until_ms") <= now.UnixMilli() {
		t.Fatalf("backoff_until not in future: %v", got.Evidence["reconcile_backoff_until_ms"])
	}
	cond, _ := got.Evidence["condition"].(map[string]any)
	if cond == nil || cond["type"] != "Blocked" || cond["status"] != true {
		t.Fatalf("condition=%v, want Blocked/true", got.Evidence["condition"])
	}
}

// Temporal-style hard cap: derived event kinds stop appending once a lane
// hits the per-lane event ceiling; essential kinds still record.
func TestLaneEventCapCircuitBreaker(t *testing.T) {
	l, _ := testLedger(t)
	ctx := t.Context()
	old := maxLaneEventsPerLane
	maxLaneEventsPerLane = 3
	defer func() { maxLaneEventsPerLane = old }()
	for i := 0; i < 5; i++ {
		if _, err := l.AppendLaneEvent(ctx, LaneEvent{LaneID: "lane-cap", Kind: "disposition"}); err != nil {
			t.Fatalf("append %d: %v", i, err)
		}
	}
	if _, err := l.AppendLaneEvent(ctx, LaneEvent{LaneID: "lane-cap", Kind: "settled"}); err != nil {
		t.Fatalf("essential append: %v", err)
	}
	events, err := l.ListLaneEvents(ctx, "lane-cap", 100)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(events) != 4 {
		t.Fatalf("events=%d, want 3 derived (capped) + 1 essential", len(events))
	}
}

// CI reachability gate: classify must never propose a transition the table
// forbids, for any state/evidence combination; every non-terminal canonical
// state must have a path to a terminal state.
func TestClassifyNeverProposesIllegalTransition(t *testing.T) {
	now := int64(1_000_000_000)
	opts := ReconcileOptions{StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SpawnAfter: 15 * time.Minute, MergeAfter: 2 * time.Hour, MergeP0After: 6 * time.Hour}
	states := []string{StateQueued, StateDispatching, StateRunning, StateStalled,
		StateBlocked, StateSettled, StateMerged, StateDeployed, StateAbandoned}
	tails := []lanequeue.TailEvidence{{},
		{Kind: "turn_end", HasTurnEnd: true, StopReason: "end_turn", HasTool: true, Silent: true},
		{RepeatedToolCalls: 5, RepeatedTool: "x"}}
	for _, st := range states {
		for _, stoppedMin := range []int64{0, 20, 120, 10000} {
			for ti, tail := range tails {
				lane := Lane{LaneID: "l", State: st, ExternalID: "e", HeartbeatBytes: 100,
					DispatchedAt: now - int64(24*time.Hour/time.Millisecond),
					SettledAt:    now - int64(24*time.Hour/time.Millisecond)}
				class, _, want, _ := classifyLane(lane, tail, ti > 0, 100,
					stoppedMin*int64(time.Minute/time.Millisecond), now, opts)
				if want != "" && want != st && !CanTransition(st, want) {
					t.Fatalf("state=%s stopped=%dm tail=%d class=%s proposes illegal %s->%s",
						st, stoppedMin, ti, class, st, want)
				}
			}
		}
	}
	for _, st := range states {
		if isTerminalLaneState(st) {
			continue
		}
		seen := map[string]bool{st: true}
		queue := []string{st}
		reaches := false
		for len(queue) > 0 {
			cur := queue[0]
			queue = queue[1:]
			if isTerminalLaneState(cur) && cur != st {
				reaches = true
			}
			for next := range transitions[cur] {
				if !seen[next] {
					seen[next] = true
					queue = append(queue, next)
				}
			}
		}
		if !reaches {
			t.Fatalf("state %s has no path to terminal", st)
		}
	}
}
