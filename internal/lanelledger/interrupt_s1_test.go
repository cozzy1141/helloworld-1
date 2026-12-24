package lanelledger

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/lanequeue"
)

func TestInterruptS1NewClasses(t *testing.T) {
	now := int64(1_000_000_000)
	opts := ReconcileOptions{
		SpawnAfter: 15 * time.Minute, StallAfter: 10 * time.Minute,
		ZombieAfter: 90 * time.Minute, MergeAfter: 2 * time.Hour, MergeP0After: 6 * time.Hour,
		OversizeBytes: DefaultOversizeBytes,
	}
	base := Lane{LaneID: "lane-x", State: StateRunning, ExternalID: "ext", HeartbeatBytes: 100,
		DispatchedAt: now - int64(time.Hour/time.Millisecond)}
	cases := []struct {
		name      string
		lane      Lane
		tail      lanequeue.TailEvidence
		tailOK    bool
		size      int64
		stopped   int64
		wantClass string
	}{
		{name: "oversize", lane: base, size: DefaultOversizeBytes, stopped: 1, wantClass: "oversize"},
		{name: "lease migration terminal", lane: func() Lane {
			l := base
			l.State = StateBlocked
			l.FailureClass, l.LastError = "migration_exhausted", "MIGRATE-EXHAUSTED"
			return l
		}(), size: 100, stopped: 1, wantClass: "lease_migration_terminal"},
		{name: "gateway", lane: base, size: 100, stopped: 1,
			tail:   lanequeue.TailEvidence{Kind: "turn_end", HasTurnEnd: true, StopReason: "rejected", StopError: "upstream_interrupted", StopStatus: 504, GatewayInterrupted: true},
			tailOK: true, wantClass: "gateway_504_429"},
		{name: "repetition", lane: base, size: 100, stopped: 1,
			tail:   lanequeue.TailEvidence{RepeatedToolCalls: 16, RepeatedTool: "edit"},
			tailOK: true, wantClass: "repetition"},
		{name: "spawn no ext", lane: func() Lane {
			l := base
			l.State, l.ExternalID, l.HeartbeatBytes = StateDispatching, "", 0
			return l
		}(), size: 0, stopped: int64(time.Hour / time.Millisecond), wantClass: "spawn_no_ext"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			class, _, _, _ := classifyLane(tc.lane, tc.tail, tc.tailOK, tc.size, tc.stopped, now, opts)
			if class != tc.wantClass {
				t.Fatalf("class=%q want %q", class, tc.wantClass)
			}
		})
	}
}

func TestInterruptS1DispositionRequeueAndReadModel(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	nowMS := now.UnixMilli()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	src, err := os.ReadFile(filepath.Join("..", "..", "scripts", "acceptance", "lane-interrupt-rootfix-20261222", "fixtures", "end_turn_tool_zero_text.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	tr := filepath.Join(root, "ext-silent.jsonl")
	if err := os.WriteFile(tr, src, 0o644); err != nil {
		t.Fatal(err)
	}
	mtime := nowMS - int64(4*time.Minute/time.Millisecond)
	if err := os.Chtimes(tr, time.UnixMilli(mtime), time.UnixMilli(mtime)); err != nil {
		t.Fatal(err)
	}
	old := nowMS - int64(2*time.Hour/time.Millisecond)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-silent", State: StateRunning, ExternalID: "ext-silent",
		TranscriptPath: tr, CreatedAt: old, QueuedAt: old, DispatchedAt: old, UpdatedAt: old,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(ctx, "lane-silent", func(x *Lane) error {
		x.HeartbeatBytes = int64(len(src))
		x.HeartbeatMtime, x.LastProgressAt, x.HeartbeatAt = mtime, mtime, mtime
		x.UpdatedAt = old
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	spawnOld := nowMS - int64(30*time.Minute/time.Millisecond)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-spawn", State: StateDispatching, CreatedAt: old,
		// Successor tickets must carry prompt_ref (sink rejects empty).
		Metadata: map[string]any{"prompt_ref": "tasks/s1-spawn.md"},
		QueuedAt: old, DispatchedAt: spawnOld, UpdatedAt: old,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(ctx, "lane-spawn", func(x *Lane) error {
		x.LastProgressAt, x.HeartbeatAt = spawnOld, spawnOld
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	res, err := l.ReconcileLanes(ctx, ReconcileOptions{
		Now: now, TranscriptRoot: root, InboxRoot: filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Errors) != 0 {
		t.Fatalf("reconcile errors: %v", res.Errors)
	}
	rows := map[string]ReconcileRow{}
	for _, r := range res.Rows {
		rows[r.LaneID] = r
	}
	if rows["lane-silent"].Class != "silent_length" || rows["lane-silent"].Disposition != "resume" || rows["lane-silent"].DispositionAtMS == 0 {
		t.Fatalf("silent row=%+v", rows["lane-silent"])
	}
	if rows["lane-spawn"].Class != "spawn_no_ext" || !rows["lane-spawn"].Requeued {
		t.Fatalf("spawn row=%+v", rows["lane-spawn"])
	}
	evs, err := l.ListLaneEvents(ctx, "lane-silent", 20)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, e := range evs {
		if e.Kind == "disposition" {
			found = true
		}
	}
	if !found {
		t.Fatalf("disposition event missing: %+v", evs)
	}
	var queued int
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT count(*) FROM lane_queue WHERE lane_id='lane-spawn' AND state='queued'`).Scan(&queued); err != nil || queued != 1 {
		t.Fatalf("queued=%d err=%v", queued, err)
	}
	snap, err := l.Snapshot(ctx)
	if err != nil {
		t.Fatal(err)
	}
	ir := snap.InterruptReconciliation
	if ir.Candidates != 2 || ir.Interrupted != 2 || ir.Live != 0 || !ir.Reconciled || ir.DispositionLatencyMS.Count != 2 || ir.DispositionLatencyMS.Max <= 0 {
		t.Fatalf("interrupt_reconciliation=%+v", ir)
	}
}

func TestInterruptS1ClaimDoubleRun(t *testing.T) {
	l, _ := testLedger(t)
	ctx := t.Context()
	if _, err := l.Register(ctx, RegisterInput{LaneID: "lane-claim", State: StateQueued}); err != nil {
		t.Fatal(err)
	}
	first, err := l.ClaimLane(ctx, "lane-claim", "owner-A")
	if err != nil || first.HTTPStatus != 200 || first.ClaimToken == "" || first.Epoch != 1 {
		t.Fatalf("first claim=%+v err=%v", first, err)
	}
	again, err := l.ClaimLane(ctx, "lane-claim", "owner-A")
	if err != nil || again.HTTPStatus != 200 || again.ClaimToken != first.ClaimToken || again.Epoch != 1 {
		t.Fatalf("idempotent claim=%+v err=%v", again, err)
	}
	conflict, err := l.ClaimLane(ctx, "lane-claim", "owner-B")
	if err != nil || conflict.HTTPStatus != 409 || conflict.ClaimedBy != "owner-A" {
		t.Fatalf("conflict claim=%+v err=%v", conflict, err)
	}
}
