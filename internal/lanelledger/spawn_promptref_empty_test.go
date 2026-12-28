package lanelledger

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Successor tickets whose prompt_ref resolves empty at all three levels
// (lane metadata -> lane evidence -> latest lane_queue ticket) must NOT be
// enqueued: the dispatch sink rejects prompt-less tickets, so enqueueing
// only manufactures a dead ticket. The block must be visible instead of
// silently dropped: evidence marker (spawn_requeue_blocked_no_prompt_ref, beta
// noteSpawnRequeueBlockedNoPromptRef) + one lane_events row
// (kind=requeue_blocked),
// exactly once across reconcile passes.
// A lane that does carry a prompt_ref keeps the existing enqueue path, and
// a blocked lane whose prompt_ref appears later must still be requeued.

func promptRefEmptyOpts(now time.Time, root, dir string) ReconcileOptions {
	return ReconcileOptions{
		Now: now, TranscriptRoot: root, InboxRoot: filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
}

func countRowsCtx(t *testing.T, l *Ledger, ctx context.Context, query string, args ...any) int {
	t.Helper()
	var n int
	if err := l.store.SQL().QueryRowContext(ctx, query, args...).Scan(&n); err != nil {
		t.Fatalf("count %q: %v", query, err)
	}
	return n
}

func assertPromptRefMissingVisible(t *testing.T, l *Ledger, ctx context.Context, laneID string) {
	t.Helper()
	lane, err := l.Get(ctx, laneID)
	if err != nil {
		t.Fatal(err)
	}
	if got := evidenceString(lane.Evidence, "spawn_requeue_blocked_no_prompt_ref"); got == "" {
		t.Fatalf("%s evidence spawn_requeue_blocked_no_prompt_ref empty (evidence=%v)",
			laneID, lane.Evidence)
	}
	if evidenceInt64(lane.Evidence, "spawn_requeue_blocked_no_prompt_ref_at_ms") <= 0 {
		t.Fatalf("%s evidence spawn_requeue_blocked_no_prompt_ref_at_ms missing (evidence=%v)", laneID, lane.Evidence)
	}
	events, err := l.ListLaneEvents(ctx, laneID, 50)
	if err != nil {
		t.Fatal(err)
	}
	skipped := 0
	for _, ev := range events {
		if ev.Kind == "requeue_blocked" {
			skipped++
			if got, _ := ev.Payload["class"].(string); got != "spawn_no_ext" {
				t.Fatalf("%s requeue_blocked payload class=%q want spawn_no_ext (payload=%v)",
					laneID, got, ev.Payload)
			}
		}
	}
	if skipped != 1 {
		t.Fatalf("%s lane_events requeue_blocked rows=%d want exactly 1 (events=%+v)", laneID, skipped, events)
	}
}

func TestSpawnPromptOnlyCancelledEmptyPromptRefNotEnqueued(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	writeTranscript := func(name string) string {
		p := filepath.Join(root, name)
		body := `{"k":"update","p":{"sessionUpdate":"user_message_chunk","content":{"text":"do the task"}}}` + "\n" +
			`{"k":"turn_end","p":{"stopReason":"cancelled"}}` + "\n"
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
		return p
	}

	// Empty at all three levels: no metadata prompt_ref, no evidence
	// prompt_ref, no lane_queue ticket at all.
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-noref", State: StateAbandoned, ExternalID: "ext-noref",
		LastError:      "cancelled: queue_exhausted prompt-only (排队耗尽, no agent output)",
		Folder:         "/work/bridge",
		TranscriptPath: writeTranscript("ext-noref.jsonl"),
		CreatedAt:      old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	// Counterexample: same shape, prompt_ref present in metadata.
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-withref", State: StateAbandoned, ExternalID: "ext-withref",
		LastError:      "cancelled: queue_exhausted prompt-only (排队耗尽, no agent output)",
		Folder:         "/work/bridge",
		TranscriptPath: writeTranscript("ext-withref.jsonl"),
		Metadata:       map[string]any{"prompt_ref": "tasks/spawn11-c1.md"},
		CreatedAt:      old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}

	opts := promptRefEmptyOpts(now, root, dir)
	res, err := l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Errors) != 0 {
		t.Fatalf("reconcile errors: %v", res.Errors)
	}

	row := reconcileRowByLane(res.Rows, "lane-noref")
	if row.Class != "spawn_no_ext" || row.Requeued {
		t.Fatalf("lane-noref class=%q requeued=%v reason=%q want spawn_no_ext/false",
			row.Class, row.Requeued, row.Reason)
	}
	if n := countRowsCtx(t, l, ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id='lane-noref'`); n != 0 {
		t.Fatalf("lane-noref lane_queue tickets=%d want 0 (empty prompt_ref must not enqueue)", n)
	}
	assertPromptRefMissingVisible(t, l, ctx, "lane-noref")

	row = reconcileRowByLane(res.Rows, "lane-withref")
	if row.Class != "spawn_no_ext" || !row.Requeued {
		t.Fatalf("lane-withref class=%q requeued=%v reason=%q want spawn_no_ext/true",
			row.Class, row.Requeued, row.Reason)
	}
	var promptRef, state string
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COALESCE(prompt_ref,''), state FROM lane_queue WHERE dispatch_id='spawn-cancelled-requeue:lane-withref:g1'`,
	).Scan(&promptRef, &state); err != nil {
		t.Fatalf("lane-withref successor ticket: %v", err)
	}
	if promptRef != "tasks/spawn11-c1.md" || state != "queued" {
		t.Fatalf("lane-withref successor prompt_ref=%q state=%q want tasks/spawn11-c1.md/queued", promptRef, state)
	}

	// Second pass: still no ticket, and the visible rows must not duplicate
	// (reconcile runs every minute; one blocked row per lane, not per pass).
	now = now.Add(time.Minute)
	l.opts.Now = func() time.Time { return now }
	opts.Now = now
	res, err = l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	if row := reconcileRowByLane(res.Rows, "lane-noref"); row.Requeued {
		t.Fatalf("lane-noref second pass requeued: %+v", row)
	}
	if n := countRowsCtx(t, l, ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id='lane-noref'`); n != 0 {
		t.Fatalf("lane-noref lane_queue tickets after pass2=%d want 0", n)
	}
	assertPromptRefMissingVisible(t, l, ctx, "lane-noref")

	// Recovery: once a prompt_ref is supplied, the blocked lane must be
	// requeued on a later pass (blocked is visible, not a silent drop).
	if _, err := l.touchLane(ctx, "lane-noref", func(x *Lane) error {
		x.Metadata = mergeMap(x.Metadata, map[string]any{"prompt_ref": "tasks/spawn11-c1-recovered.md"})
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Minute)
	l.opts.Now = func() time.Time { return now }
	opts.Now = now
	res, err = l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	if row := reconcileRowByLane(res.Rows, "lane-noref"); !row.Requeued {
		t.Fatalf("lane-noref after prompt_ref supplied requeued=false row=%+v", row)
	}
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COALESCE(prompt_ref,''), state FROM lane_queue WHERE dispatch_id='spawn-cancelled-requeue:lane-noref:g1'`,
	).Scan(&promptRef, &state); err != nil {
		t.Fatalf("lane-noref recovered successor ticket: %v", err)
	}
	if promptRef != "tasks/spawn11-c1-recovered.md" || state != "queued" {
		t.Fatalf("lane-noref recovered prompt_ref=%q state=%q want tasks/spawn11-c1-recovered.md/queued",
			promptRef, state)
	}
}

// The non-terminal spawn_no_ext path (requeueSpawnNoExt) has the same guard:
// empty prompt_ref -> no ticket + visible blocked rows; with prompt_ref ->
// ticket enqueued as before.
func TestSpawnNoExtEmptyPromptRefNotEnqueued(t *testing.T) {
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
		LaneID: "lane-spawn-noref", State: StateDispatching,
		Folder:    "/work/bridge",
		CreatedAt: old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-spawn-withref", State: StateDispatching,
		Folder:    "/work/bridge",
		Metadata:  map[string]any{"prompt_ref": "tasks/spawn11-c1-noext.md"},
		CreatedAt: old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}

	opts := promptRefEmptyOpts(now, root, dir)
	res, err := l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Errors) != 0 {
		t.Fatalf("reconcile errors: %v", res.Errors)
	}
	row := reconcileRowByLane(res.Rows, "lane-spawn-noref")
	if row.Class != "spawn_no_ext" || row.Requeued {
		t.Fatalf("lane-spawn-noref class=%q requeued=%v reason=%q want spawn_no_ext/false",
			row.Class, row.Requeued, row.Reason)
	}
	if n := countRowsCtx(t, l, ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id='lane-spawn-noref'`); n != 0 {
		t.Fatalf("lane-spawn-noref lane_queue tickets=%d want 0", n)
	}
	assertPromptRefMissingVisible(t, l, ctx, "lane-spawn-noref")

	row = reconcileRowByLane(res.Rows, "lane-spawn-withref")
	if row.Class != "spawn_no_ext" || !row.Requeued {
		t.Fatalf("lane-spawn-withref class=%q requeued=%v reason=%q want spawn_no_ext/true",
			row.Class, row.Requeued, row.Reason)
	}
	var promptRef string
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COALESCE(prompt_ref,'') FROM lane_queue WHERE lane_id='lane-spawn-withref' AND state='queued'`,
	).Scan(&promptRef); err != nil {
		t.Fatalf("lane-spawn-withref successor ticket: %v", err)
	}
	if promptRef != "tasks/spawn11-c1-noext.md" {
		t.Fatalf("lane-spawn-withref successor prompt_ref=%q want tasks/spawn11-c1-noext.md", promptRef)
	}

	// Second pass must not duplicate the blocked rows for the empty lane.
	now = now.Add(time.Minute)
	l.opts.Now = func() time.Time { return now }
	opts.Now = now
	if _, err := l.ReconcileLanes(ctx, opts); err != nil {
		t.Fatal(err)
	}
	assertPromptRefMissingVisible(t, l, ctx, "lane-spawn-noref")
	if n := countRowsCtx(t, l, ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id='lane-spawn-noref'`); n != 0 {
		t.Fatalf("lane-spawn-noref lane_queue tickets after pass2=%d want 0", n)
	}
}
