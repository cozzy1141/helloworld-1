package lanelledger

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/lanequeue"
)

func TestInterruptS2ClassifySpawnCancelled(t *testing.T) {
	now := int64(1_000_000_000)
	opts := ReconcileOptions{
		SpawnAfter: 15 * time.Minute, StallAfter: 10 * time.Minute,
		ZombieAfter: 90 * time.Minute, MergeAfter: 2 * time.Hour, MergeP0After: 6 * time.Hour,
		OversizeBytes: DefaultOversizeBytes,
	}
	lane := Lane{
		LaneID: "lane-cancelled", State: StateAbandoned, ExternalID: "",
		LastError:    "cancelled: dispatch_repo_probe_failed (repo probe failed; no external id)",
		DispatchedAt: now - int64(5*time.Minute/time.Millisecond),
	}
	class, _, _, failure := classifyLane(lane, lanequeue.TailEvidence{}, false, 0, now-lane.DispatchedAt, now, opts)
	if class != "spawn_no_ext" || failure != "spawn_no_ext" {
		t.Fatalf("spawn cancelled class=%q failure=%q want spawn_no_ext", class, failure)
	}

	operator := lane
	operator.LastError = "operator cancelled the lane"
	if got, _, _, _ := classifyLane(operator, lanequeue.TailEvidence{}, false, 0, 0, now, opts); got != "terminal" {
		t.Fatalf("operator cancelled class=%q want terminal (must not requeue)", got)
	}
	withExt := lane
	withExt.ExternalID = "ext-already-spawned"
	if got, _, _, _ := classifyLane(withExt, lanequeue.TailEvidence{}, false, 0, 0, now, opts); got != "terminal" {
		t.Fatalf("cancelled with external class=%q want terminal", got)
	}
	if got, _, _, _ := classifyLaneWithPrev(lane, lanequeue.TailEvidence{}, false, true, 12, 12, 0, now, opts); got != "terminal" {
		t.Fatalf("cancelled with transcript class=%q want terminal", got)
	}
	evidenceOnly := lane
	evidenceOnly.LastError = "cancelled"
	evidenceOnly.Evidence = map[string]any{"task_error_code": "dispatch_repo_probe_failed"}
	if got, _, _, _ := classifyLane(evidenceOnly, lanequeue.TailEvidence{}, false, 0, 0, now, opts); got != "spawn_no_ext" {
		t.Fatalf("cancelled with tasklog evidence class=%q want spawn_no_ext", got)
	}
}

func TestInterruptS2ReconcileRequeueSpawnCancelledOnce(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-spawn-cancelled", State: StateAbandoned,
		LastError: "cancelled: dispatch_repo_probe_failed (repo probe failed; no external id)",
		Folder:    "/work/project",
		// Successor tickets must carry prompt_ref (sink rejects empty);
		// the empty-ref blocked path is covered by
		// TestSpawnRequeueNoPromptRefBlockedVisible.
		Metadata:  map[string]any{"prompt_ref": "tasks/s2-spawn-cancelled.md"},
		CreatedAt: old.UnixMilli(), DispatchedAt: old.UnixMilli(),
		UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	opts := ReconcileOptions{
		Now: now, TranscriptRoot: root, InboxRoot: filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
	res, err := l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Errors) != 0 {
		t.Fatalf("reconcile errors: %v", res.Errors)
	}
	row := reconcileRowByLane(res.Rows, "lane-spawn-cancelled")
	if row.Class != "spawn_no_ext" || !row.Requeued {
		t.Fatalf("cancelled spawn row=%+v want spawn_no_ext requeued=true", row)
	}
	var total, queued int
	var dispatchID, state, workingDir string
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*), COALESCE(MAX(state), ''), COALESCE(MAX(dispatch_id), ''), COALESCE(MAX(working_dir), '') FROM lane_queue WHERE lane_id=?`,
		"lane-spawn-cancelled").Scan(&total, &state, &dispatchID, &workingDir); err != nil {
		t.Fatal(err)
	}
	if total != 1 || state != "queued" || dispatchID != "spawn-cancelled-requeue:lane-spawn-cancelled:g1" || workingDir != "/work/project" {
		t.Fatalf("requeued ticket total=%d state=%q dispatch=%q workdir=%q", total, state, dispatchID, workingDir)
	}
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id=? AND state='queued'`, "lane-spawn-cancelled").Scan(&queued); err != nil || queued != 1 {
		t.Fatalf("queued=%d err=%v", queued, err)
	}
	lane, err := l.Get(ctx, "lane-spawn-cancelled")
	if err != nil {
		t.Fatal(err)
	}
	if got := evidenceString(lane.Evidence, "spawn_cancelled_requeue"); got != dispatchID {
		t.Fatalf("requeue evidence=%q want %q", got, dispatchID)
	}
	events, err := l.ListLaneEvents(ctx, "lane-spawn-cancelled", 20)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, ev := range events {
		if ev.Kind == "requeue" {
			found = true
		}
	}
	if !found {
		t.Fatalf("requeue event missing: %+v", events)
	}

	// The requeued ticket is consumed by the downstream dispatcher; reconciling
	// the still-terminal old lane must not enqueue a second re-dispatch.
	if _, err := l.store.SQL().ExecContext(ctx, `UPDATE lane_queue SET state='dispatched' WHERE dispatch_id=?`, dispatchID); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	l.opts.Now = func() time.Time { return now }
	opts.Now = now
	res, err = l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	row = reconcileRowByLane(res.Rows, "lane-spawn-cancelled")
	if row.Class != "spawn_no_ext" || row.Requeued {
		t.Fatalf("second reconcile row=%+v want spawn_no_ext requeued=false", row)
	}
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id=?`, "lane-spawn-cancelled").Scan(&total); err != nil || total != 1 {
		t.Fatalf("after second reconcile total=%d err=%v want 1", total, err)
	}
}

func TestInterruptS2SpawnCancelledRequeueKillSwitch(t *testing.T) {
	t.Setenv("BRIDGE_SPAWN_CANCELLED_REQUEUE", "off")
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-kill-switch", State: StateAbandoned,
		LastError: "cancelled: dispatch_repo_probe_failed (repo probe failed; no external id)",
		Folder:    "/work/project", CreatedAt: old.UnixMilli(), DispatchedAt: old.UnixMilli(),
		UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	res, err := l.ReconcileLanes(ctx, ReconcileOptions{
		Now: now, TranscriptRoot: filepath.Join(dir, "transcripts"), InboxRoot: filepath.Join(dir, "inbox"),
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
	row := reconcileRowByLane(res.Rows, "lane-kill-switch")
	if row.Class != "spawn_no_ext" || row.Requeued {
		t.Fatalf("kill-switch row=%+v want spawn_no_ext requeued=false", row)
	}
	var total int
	if err := l.store.SQL().QueryRowContext(ctx, `SELECT count(*) FROM lane_queue WHERE lane_id=?`, "lane-kill-switch").Scan(&total); err != nil || total != 0 {
		t.Fatalf("kill-switch lane_queue count=%d err=%v want 0", total, err)
	}
}

func reconcileRowByLane(rows []ReconcileRow, laneID string) ReconcileRow {
	for _, r := range rows {
		if r.LaneID == laneID {
			return r
		}
	}
	return ReconcileRow{}
}
