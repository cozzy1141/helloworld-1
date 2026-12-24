package lanelledger

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// PLAN §1.1 (8554-8563 shape): a session that was cancelled after queue
// exhaustion has an external id and a prompt-only transcript (no agent text,
// no tool call). It must be classified spawn_no_ext and requeued exactly
// once, with the successor ticket carrying the original prompt_ref (the
// sink rejects tickets without prompt/prompt_ref).
func TestSpawnPromptOnlyCancelledRequeuedWithPromptRef(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	writeTranscript := func(name string, lines ...string) string {
		p := filepath.Join(root, name)
		body := ""
		for _, ln := range lines {
			body += ln + "\n"
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
		return p
	}
	promptOnly := []string{
		`{"k":"update","p":{"sessionUpdate":"user_message_chunk","content":{"text":"do the task"}}}`,
		`{"k":"turn_end","p":{"stopReason":"cancelled"}}`,
	}

	// Lane A: prompt_ref carried in lane metadata (SyncQueue mirrors it there).
	trA := writeTranscript("ext-8554.jsonl", promptOnly...)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-8554", State: StateAbandoned, ExternalID: "ext-8554",
		LastError:      "cancelled: queue_exhausted prompt-only (排队耗尽, no agent output)",
		Folder:         "/work/bridge",
		TranscriptPath: trA,
		Metadata:       map[string]any{"prompt_ref": "tasks/spawn11-a.md"},
		CreatedAt:      old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}

	// Lane B: no metadata; prompt_ref only on the original (cancelled) ticket.
	trB := writeTranscript("ext-8555.jsonl", promptOnly...)
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-8555", State: StateAbandoned, ExternalID: "ext-8555",
		LastError:      "cancelled after queue exhausted; prompt_only transcript",
		Folder:         "/work/bridge",
		TranscriptPath: trB,
		CreatedAt:      old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := l.store.EnqueueLane(ctx, bridgedb.LaneEnqueueInput{
		DispatchID: "orig-8555", LaneID: "lane-8555", AgentType: "lane",
		WorkingDir: "/work/bridge", PromptRef: "tasks/spawn11-b.md", MaxAttempts: 5,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.store.SQL().ExecContext(ctx,
		`UPDATE lane_queue SET state='cancelled' WHERE dispatch_id='orig-8555'`); err != nil {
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
	for laneID, wantRef := range map[string]string{
		"lane-8554": "tasks/spawn11-a.md",
		"lane-8555": "tasks/spawn11-b.md",
	} {
		row := reconcileRowByLane(res.Rows, laneID)
		if row.Class != "spawn_no_ext" || !row.Requeued {
			t.Fatalf("%s row class=%q requeued=%v reason=%q want spawn_no_ext/true",
				laneID, row.Class, row.Requeued, row.Reason)
		}
		var promptRef, state string
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT COALESCE(prompt_ref,''), state FROM lane_queue WHERE dispatch_id=?`,
			"spawn-cancelled-requeue:"+laneID+":g1").Scan(&promptRef, &state); err != nil {
			t.Fatalf("%s successor ticket: %v", laneID, err)
		}
		if promptRef != wantRef || state != "queued" {
			t.Fatalf("%s successor prompt_ref=%q state=%q want %q/queued", laneID, promptRef, state, wantRef)
		}
	}

	// Idempotent: a second pass must not enqueue another successor.
	now = now.Add(time.Minute)
	l.opts.Now = func() time.Time { return now }
	opts.Now = now
	res, err = l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, laneID := range []string{"lane-8554", "lane-8555"} {
		row := reconcileRowByLane(res.Rows, laneID)
		if row.Requeued {
			t.Fatalf("%s second pass requeued again: %+v", laneID, row)
		}
		var total int
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT count(*) FROM lane_queue WHERE dispatch_id=?`,
			"spawn-cancelled-requeue:"+laneID+":g1").Scan(&total); err != nil || total != 1 {
			t.Fatalf("%s successor count=%d err=%v want 1", laneID, total, err)
		}
	}
}

// Counterexample: an operator-cancelled session that already produced agent
// output must stay terminal and never be requeued — even if its error text
// happens to mention queue exhaustion.
func TestSpawnOperatorCancelledWithAgentOutputNotRequeued(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	tr := filepath.Join(root, "ext-op.jsonl")
	body := `{"k":"update","p":{"sessionUpdate":"user_message_chunk","content":{"text":"do the task"}}}` + "\n" +
		`{"k":"update","p":{"sessionUpdate":"agent_message_chunk","content":{"text":"working on it"}}}` + "\n" +
		`{"k":"turn_end","p":{"stopReason":"cancelled"}}` + "\n"
	if err := os.WriteFile(tr, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(tr, old, old); err != nil {
		t.Fatal(err)
	}
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-operator", State: StateAbandoned, ExternalID: "ext-op",
		LastError:      "operator cancelled the lane (queue_exhausted noted in passing)",
		Folder:         "/work/bridge",
		TranscriptPath: tr,
		Metadata:       map[string]any{"prompt_ref": "tasks/op.md"},
		CreatedAt:      old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	opts := ReconcileOptions{
		Now: now, TranscriptRoot: root, InboxRoot: filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
	// Two passes: the first may report first-observation transcript growth;
	// by the second the lane must settle terminal with no successor ticket.
	var row ReconcileRow
	for i := 0; i < 2; i++ {
		res, err := l.ReconcileLanes(ctx, opts)
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Errors) != 0 {
			t.Fatalf("reconcile errors: %v", res.Errors)
		}
		row = reconcileRowByLane(res.Rows, "lane-operator")
		if row.Requeued {
			t.Fatalf("pass %d: operator-cancelled lane requeued: %+v", i, row)
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
		opts.Now = now
	}
	if row.Class != "terminal" {
		t.Fatalf("operator-cancelled class=%q reason=%q want terminal", row.Class, row.Reason)
	}
	var total int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id='lane-operator'`).Scan(&total); err != nil || total != 0 {
		t.Fatalf("operator lane_queue count=%d err=%v want 0", total, err)
	}
}
