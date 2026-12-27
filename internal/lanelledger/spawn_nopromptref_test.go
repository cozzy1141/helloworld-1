package lanelledger

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// PLAN §1.1 spawn11 residual: when prompt_ref resolves empty at all three
// levels (lane metadata, lane evidence, original lane_queue ticket), the
// successor ticket was still enqueued with PromptRef="". The dispatch sink
// rejects tickets without prompt/prompt_ref, so that ticket can only burn
// attempts and die — the task is lost behind a queued-looking row. The
// requeue must instead fail visible: no ticket, an evidence marker, and
// exactly one requeue_blocked event across reconcile passes. If a
// prompt_ref later appears, the successor must still be enqueued (the
// blocked marker is not a permanent tombstone).
func TestSpawnRequeueNoPromptRefBlockedVisible(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	tr := filepath.Join(root, "ext-noref.jsonl")
	body := `{"k":"update","p":{"sessionUpdate":"user_message_chunk","content":{"text":"do the task"}}}` + "\n" +
		`{"k":"turn_end","p":{"stopReason":"cancelled"}}` + "\n"
	if err := os.WriteFile(tr, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(tr, old, old); err != nil {
		t.Fatal(err)
	}

	// Lane A: terminal prompt-only cancelled, no prompt_ref anywhere
	// (requeueSpawnCancelled path).
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-noref-terminal", State: StateAbandoned, ExternalID: "ext-noref",
		LastError:      "cancelled: queue_exhausted prompt-only (排队耗尽, no agent output)",
		Folder:         "/work/bridge",
		TranscriptPath: tr,
		CreatedAt:      old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	// Lane B: non-terminal, never got an external id, no prompt_ref
	// (requeueSpawnNoExt path).
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-noref-queued", State: StateQueued,
		Folder:    "/work/bridge",
		CreatedAt: old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}

	opts := ReconcileOptions{
		Now: now, TranscriptRoot: root, InboxRoot: filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
	for pass := 0; pass < 2; pass++ {
		res, err := l.ReconcileLanes(ctx, opts)
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Errors) != 0 {
			t.Fatalf("pass %d reconcile errors: %v", pass, res.Errors)
		}
		for _, laneID := range []string{"lane-noref-terminal", "lane-noref-queued"} {
			row := reconcileRowByLane(res.Rows, laneID)
			if row.Class != "spawn_no_ext" || row.Requeued {
				t.Fatalf("pass %d %s class=%q requeued=%v reason=%q want spawn_no_ext/false",
					pass, laneID, row.Class, row.Requeued, row.Reason)
			}
			var tickets int
			if err := l.store.SQL().QueryRowContext(ctx,
				`SELECT count(*) FROM lane_queue WHERE lane_id=?`, laneID).Scan(&tickets); err != nil || tickets != 0 {
				t.Fatalf("pass %d %s lane_queue count=%d err=%v want 0 (empty prompt_ref ticket must not be enqueued)",
					pass, laneID, tickets, err)
			}
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
		opts.Now = now
	}

	// Blocked state is visible exactly once per lane: evidence marker plus a
	// single requeue_blocked event (no per-pass event spam).
	for _, laneID := range []string{"lane-noref-terminal", "lane-noref-queued"} {
		lane, err := l.Get(ctx, laneID)
		if err != nil {
			t.Fatal(err)
		}
		if evidenceString(lane.Evidence, "spawn_requeue_blocked_no_prompt_ref") == "" {
			t.Fatalf("%s missing spawn_requeue_blocked_no_prompt_ref evidence: %v", laneID, lane.Evidence)
		}
		var events int
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT count(*) FROM lane_events WHERE lane_id=? AND kind='requeue_blocked'`,
			laneID).Scan(&events); err != nil || events != 1 {
			t.Fatalf("%s requeue_blocked events=%d err=%v want exactly 1", laneID, events, err)
		}
	}

	// Recovery: once a prompt_ref appears (metadata mirror), the terminal
	// lane's successor is enqueued with it — blocked is not terminal.
	if _, err := l.touchLane(ctx, "lane-noref-terminal", func(x *Lane) error {
		if x.Metadata == nil {
			x.Metadata = map[string]any{}
		}
		x.Metadata["prompt_ref"] = "tasks/recovered.md"
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	res, err := l.ReconcileLanes(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Errors) != 0 {
		t.Fatalf("recovery reconcile errors: %v", res.Errors)
	}
	row := reconcileRowByLane(res.Rows, "lane-noref-terminal")
	if !row.Requeued {
		t.Fatalf("recovery pass requeued=false class=%q reason=%q want successor enqueued", row.Class, row.Reason)
	}
	var promptRef, state string
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COALESCE(prompt_ref,''), state FROM lane_queue WHERE dispatch_id=?`,
		"spawn-cancelled-requeue:lane-noref-terminal:g1").Scan(&promptRef, &state); err != nil {
		t.Fatalf("recovery successor ticket: %v", err)
	}
	if promptRef != "tasks/recovered.md" || state != "queued" {
		t.Fatalf("recovery successor prompt_ref=%q state=%q want tasks/recovered.md/queued", promptRef, state)
	}
}
