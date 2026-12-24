package lanelledger

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/lanequeue"
)

// A requeued spawn_no_ext lane keeps its queued ticket. The queue mirror must
// not try to demote the still-dispatching lane back to queued on every pass:
// that is an illegal transition which appends one lane_event per reconcile and
// leaves the claim/requeue loop unclosed.
func TestInterruptS0R2QueueMirrorDoesNotDemoteRequeuedLane(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	nowMS := now.UnixMilli()
	l.opts.Now = func() time.Time { return now }
	old := nowMS - int64(30*time.Minute/time.Millisecond)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-requeue-loop", State: StateDispatching,
		// Successor tickets must carry prompt_ref (sink rejects empty).
		Metadata:  map[string]any{"prompt_ref": "tasks/s0r2-requeue-loop.md"},
		CreatedAt: old, QueuedAt: old, DispatchedAt: old, UpdatedAt: old,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(ctx, "lane-requeue-loop", func(x *Lane) error {
		x.LastProgressAt, x.HeartbeatAt = old, old
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	opts := ReconcileOptions{
		Now: now, TranscriptRoot: filepath.Join(dir, "transcripts"), InboxRoot: filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: time.Hour, ZombieAfter: 2 * time.Hour,
		MergeAfter: 2 * time.Hour, MergeP0After: 6 * time.Hour,
		SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
	for pass := 1; pass <= 2; pass++ {
		res, err := l.ReconcileLanes(ctx, opts)
		if err != nil {
			t.Fatalf("pass %d reconcile: %v", pass, err)
		}
		if len(res.Errors) != 0 {
			t.Fatalf("pass %d reconcile errors: %v", pass, res.Errors)
		}
		row := ReconcileRow{}
		for _, r := range res.Rows {
			if r.LaneID == "lane-requeue-loop" {
				row = r
			}
		}
		if row.Class != "spawn_no_ext" {
			t.Fatalf("pass %d class=%q want spawn_no_ext (row=%+v)", pass, row.Class, row)
		}
		var illegal int
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT count(*) FROM lane_events WHERE lane_id='lane-requeue-loop' AND kind='illegal_transition'`,
		).Scan(&illegal); err != nil {
			t.Fatal(err)
		}
		if illegal != 0 {
			t.Fatalf("pass %d: queue mirror produced %d illegal_transition events", pass, illegal)
		}
		var queued int
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT count(*) FROM lane_queue WHERE lane_id='lane-requeue-loop' AND state='queued'`,
		).Scan(&queued); err != nil {
			t.Fatal(err)
		}
		if queued != 1 {
			t.Fatalf("pass %d: queued tickets=%d want 1 (idempotent requeue)", pass, queued)
		}
		lane, err := l.Get(ctx, "lane-requeue-loop")
		if err != nil {
			t.Fatal(err)
		}
		if CanonicalState(lane.State) != StateDispatching {
			t.Fatalf("pass %d: lane state=%q want dispatching (never demote)", pass, lane.State)
		}
	}
}

// Dual-snapshot liveness: equal snapshots are a stall, byte growth is live, and
// a recent heartbeat inside the stall window is not an interruption.
func TestInterruptS0R2DualSnapshotLiveness(t *testing.T) {
	now := int64(1_000_000_000)
	opts := ReconcileOptions{
		SpawnAfter: 15 * time.Minute, StallAfter: 5 * time.Minute,
		ZombieAfter: 30 * time.Minute, MergeAfter: 2 * time.Hour, MergeP0After: 6 * time.Hour,
		OversizeBytes: DefaultOversizeBytes,
	}
	base := Lane{
		LaneID: "lane-dual", State: StateRunning, ExternalID: "ext-dual",
		HeartbeatBytes: 100, DispatchedAt: now - int64(time.Hour/time.Millisecond),
	}
	cases := []struct {
		name          string
		prev, size    int64
		stopped       int64
		heartbeatLive bool
		want          string
	}{
		{name: "equal snapshots stall", prev: 100, size: 100, stopped: int64(2 * time.Hour / time.Millisecond), want: "stall_zombie"},
		{name: "growth is live", prev: 100, size: 150, stopped: int64(2 * time.Hour / time.Millisecond), want: "live"},
		{name: "heartbeat inside window", prev: 100, size: 100, stopped: int64(time.Minute / time.Millisecond), want: "unknown"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			l := base
			l.HeartbeatLive = tc.heartbeatLive
			class, reason, _, _ := classifyLaneWithPrev(
				l, lanequeue.TailEvidence{}, false, false, tc.prev, tc.size, tc.stopped, now, opts,
			)
			if class != tc.want {
				t.Fatalf("class=%q reason=%q want %q", class, reason, tc.want)
			}
		})
	}
}
