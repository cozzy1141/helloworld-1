package lanelledger

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// §1.1 ACP dispatch immediate-cancelled slice: structured spawn-failure
// error_codes, bare-cancelled prompt-only sessions, generation+backoff
// requeue, and consecutive-cancelled streak disposition.

func acpCancelOpts(dir, root string, now time.Time) ReconcileOptions {
	return ReconcileOptions{
		Now: now, TranscriptRoot: root, InboxRoot: filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
}

func acpCancelTicket(t *testing.T, l *Ledger, dispatchID string) (state string, notBefore int64) {
	t.Helper()
	if err := l.store.SQL().QueryRowContext(t.Context(),
		`SELECT state, not_before_at FROM lane_queue WHERE dispatch_id=?`, dispatchID).
		Scan(&state, &notBefore); err != nil {
		t.Fatalf("ticket %s: %v", dispatchID, err)
	}
	return state, notBefore
}

func TestSpawnCancellationStructuredCodeAllowlist(t *testing.T) {
	codes := []string{
		"coldstart_timeout", "spawn_budget_exhausted", "agent_probe_failed",
		"checkout_not_ready", "capability_unavailable", "spawn_candidate_unavailable",
		"no_available_backend", "all_backends_unavailable", "deferred_bind_failed",
		"adapter_start_failed", "connect_failed", "backend_unavailable",
		// Existing needle codes, exact structured form.
		"dispatch_repo_probe_failed", "repo_probe_failed", "spawn_cancelled",
		"spawn_no_ext", "queue_exhausted", "prompt_only",
	}
	for _, code := range codes {
		lane := Lane{LaneID: "x", State: StateAbandoned, LastError: "cancelled",
			Evidence: map[string]any{"task_error_code": code}}
		if !spawnCancellationEvidence(lane) {
			t.Fatalf("structured task_error_code %q not recognised", code)
		}
	}
	// Bare cancelled and unknown codes never hit on their own; a code merely
	// mentioned in free text is not a structured error_code.
	for name, lane := range map[string]Lane{
		"bare":    {LaneID: "x", State: StateAbandoned, LastError: "cancelled"},
		"unknown": {LaneID: "x", State: StateAbandoned, LastError: "cancelled", Evidence: map[string]any{"task_error_code": "some_other_code"}},
		"mention": {LaneID: "x", State: StateAbandoned, LastError: "operator note: coldstart_timeout seen earlier, cancelled by hand"},
	} {
		if spawnCancellationEvidence(lane) {
			t.Fatalf("%s lane must not be spawn-cancellation evidence: %+v", name, lane)
		}
	}
}

func TestSpawnACPCancelColdstartTimeoutRequeuedWithBackoff(t *testing.T) {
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
		LaneID: "lane-coldstart", State: StateAbandoned, LastError: "cancelled",
		Folder: "/work/bridge", Metadata: map[string]any{"prompt_ref": "tasks/probe.md"},
		Evidence:  map[string]any{"task_error_code": "coldstart_timeout"},
		CreatedAt: old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	opts := acpCancelOpts(dir, root, now)
	res, err := l.ReconcileLanes(ctx, opts)
	if err != nil || len(res.Errors) != 0 {
		t.Fatalf("reconcile err=%v errors=%v", err, res.Errors)
	}
	row := reconcileRowByLane(res.Rows, "lane-coldstart")
	if row.Class != "spawn_no_ext" || !row.Requeued {
		t.Fatalf("row class=%q requeued=%v reason=%q want spawn_no_ext/true", row.Class, row.Requeued, row.Reason)
	}
	state, notBefore := acpCancelTicket(t, l, "spawn-cancelled-requeue:lane-coldstart:g1")
	if state != "queued" || notBefore != now.UnixMilli()+30_000 {
		t.Fatalf("g1 ticket state=%q not_before=%d want queued/%d", state, notBefore, now.UnixMilli()+30_000)
	}
	lane, err := l.Get(ctx, "lane-coldstart")
	if err != nil {
		t.Fatal(err)
	}
	if got := evidenceInt64(lane.Evidence, "spawn_cancelled_requeue_generation"); got != 1 {
		t.Fatalf("evidence generation=%d want 1 (%v)", got, lane.Evidence)
	}
	// Idempotent second pass: queued successor is not duplicated.
	now = now.Add(time.Minute)
	l.opts.Now = func() time.Time { return now }
	opts.Now = now
	res, err = l.ReconcileLanes(ctx, opts)
	if err != nil || len(res.Errors) != 0 {
		t.Fatalf("second reconcile err=%v errors=%v", err, res.Errors)
	}
	if row := reconcileRowByLane(res.Rows, "lane-coldstart"); row.Requeued {
		t.Fatalf("second pass requeued again: %+v", row)
	}
	var total int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id='lane-coldstart'`).Scan(&total); err != nil || total != 1 {
		t.Fatalf("ticket count=%d err=%v want 1", total, err)
	}
}

func TestSpawnACPCancelBareCancelledPromptOnlyRequeued(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	write := func(name, agent string) string {
		p := filepath.Join(root, name)
		body := `{"k":"update","p":{"sessionUpdate":"user_message_chunk","content":{"text":"do it"}}}` + "\n" + agent +
			`{"k":"turn_end","p":{"stopReason":"cancelled"}}` + "\n"
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
		return p
	}
	// Bare cancelled, prompt-only transcript (no agent output): requeue.
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-bare-po", State: StateAbandoned, ExternalID: "ext-bare-po",
		LastError: "cancelled", Folder: "/work/bridge", TranscriptPath: write("ext-bare-po.jsonl", ""),
		Metadata:  map[string]any{"prompt_ref": "tasks/bare.md"},
		CreatedAt: old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	// Counterexample: bare cancelled but agent output exists: stay terminal.
	agent := `{"k":"update","p":{"sessionUpdate":"agent_message_chunk","content":{"text":"working"}}}` + "\n"
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-bare-op", State: StateAbandoned, ExternalID: "ext-bare-op",
		LastError: "cancelled", Folder: "/work/bridge", TranscriptPath: write("ext-bare-op.jsonl", agent),
		Metadata:  map[string]any{"prompt_ref": "tasks/op.md"},
		CreatedAt: old.Add(time.Minute).UnixMilli(), DispatchedAt: old.Add(time.Minute).UnixMilli(),
		UpdatedAt: old.Add(time.Minute).UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	opts := acpCancelOpts(dir, root, now)
	var opRow ReconcileRow
	for i := 0; i < 2; i++ {
		res, err := l.ReconcileLanes(ctx, opts)
		if err != nil || len(res.Errors) != 0 {
			t.Fatalf("pass %d err=%v errors=%v", i, err, res.Errors)
		}
		if i == 0 {
			row := reconcileRowByLane(res.Rows, "lane-bare-po")
			if row.Class != "spawn_no_ext" || !row.Requeued {
				t.Fatalf("bare prompt-only row class=%q requeued=%v reason=%q", row.Class, row.Requeued, row.Reason)
			}
			acpCancelTicket(t, l, "spawn-cancelled-requeue:lane-bare-po:g1")
		}
		opRow = reconcileRowByLane(res.Rows, "lane-bare-op")
		if opRow.Requeued {
			t.Fatalf("pass %d operator lane requeued: %+v", i, opRow)
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
		opts.Now = now
	}
	if opRow.Class != "terminal" {
		t.Fatalf("operator class=%q reason=%q want terminal", opRow.Class, opRow.Reason)
	}
	var total int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id='lane-bare-op'`).Scan(&total); err != nil || total != 0 {
		t.Fatalf("operator ticket count=%d err=%v want 0", total, err)
	}
}

func TestSpawnACPCancelStreakGenerationBackoffAndCap(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	for i := 1; i <= 3; i++ {
		at := old.Add(time.Duration(i) * time.Minute)
		if _, err := l.Register(ctx, RegisterInput{
			LaneID: fmt.Sprintf("lane-streak-%d", i), State: StateAbandoned, LastError: "cancelled",
			Folder: "/work/bridge", Metadata: map[string]any{"prompt_ref": "tasks/probe.md"},
			Evidence:  map[string]any{"task_error_code": "coldstart_timeout"},
			CreatedAt: at.UnixMilli(), DispatchedAt: at.UnixMilli(), UpdatedAt: at.UnixMilli(),
		}); err != nil {
			t.Fatal(err)
		}
	}
	opts := acpCancelOpts(dir, root, now)
	res, err := l.ReconcileLanes(ctx, opts)
	if err != nil || len(res.Errors) != 0 {
		t.Fatalf("reconcile err=%v errors=%v", err, res.Errors)
	}
	// Trailing streak >=3 raises g1 backoff one tier: 30s -> 60s.
	for i := 1; i <= 3; i++ {
		laneID := fmt.Sprintf("lane-streak-%d", i)
		if row := reconcileRowByLane(res.Rows, laneID); !row.Requeued {
			t.Fatalf("%s not requeued: %+v", laneID, row)
		}
		_, notBefore := acpCancelTicket(t, l, "spawn-cancelled-requeue:"+laneID+":g1")
		if notBefore != now.UnixMilli()+60_000 {
			t.Fatalf("%s not_before=%d want streak-raised %d", laneID, notBefore, now.UnixMilli()+60_000)
		}
		lane, err := l.Get(ctx, laneID)
		if err != nil {
			t.Fatal(err)
		}
		if got := evidenceInt64(lane.Evidence, "spawn_cancelled_streak"); got < 3 {
			t.Fatalf("%s evidence streak=%d want >=3", laneID, got)
		}
	}
	events, err := l.ListLaneEvents(ctx, "lane-streak-3", 20)
	if err != nil {
		t.Fatal(err)
	}
	foundStreak := false
	for _, ev := range events {
		if ev.Kind == "spawn_cancelled_streak" {
			foundStreak = true
		}
	}
	if !foundStreak {
		t.Fatalf("streak disposition event missing: %+v", events)
	}

	// Successor generations: each terminal-cancelled successor ticket
	// advances generation with capped backoff, up to MaxAttempts (5).
	wantBackoff := map[int]int64{2: 180_000, 3: 180_000, 4: 180_000, 5: 180_000}
	for gen := 2; gen <= 5; gen++ {
		prev := fmt.Sprintf("spawn-cancelled-requeue:lane-streak-3:g%d", gen-1)
		if _, err := l.store.SQL().ExecContext(ctx,
			`UPDATE lane_queue SET state='cancelled', last_error='coldstart_timeout' WHERE dispatch_id=?`, prev); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
		opts.Now = now
		res, err = l.ReconcileLanes(ctx, opts)
		if err != nil || len(res.Errors) != 0 {
			t.Fatalf("gen %d reconcile err=%v errors=%v", gen, err, res.Errors)
		}
		if row := reconcileRowByLane(res.Rows, "lane-streak-3"); !row.Requeued {
			t.Fatalf("gen %d not requeued: %+v", gen, row)
		}
		_, notBefore := acpCancelTicket(t, l, fmt.Sprintf("spawn-cancelled-requeue:lane-streak-3:g%d", gen))
		if notBefore != now.UnixMilli()+wantBackoff[gen] {
			t.Fatalf("gen %d not_before=%d want %d", gen, notBefore, now.UnixMilli()+wantBackoff[gen])
		}
		lane, err := l.Get(ctx, "lane-streak-3")
		if err != nil {
			t.Fatal(err)
		}
		if got := evidenceInt64(lane.Evidence, "spawn_cancelled_requeue_generation"); got != int64(gen) {
			t.Fatalf("evidence generation=%d want %d", got, gen)
		}
	}
	// Generation 6 exceeds the cap: stop, leave a visible row, no ticket.
	if _, err := l.store.SQL().ExecContext(ctx,
		`UPDATE lane_queue SET state='cancelled', last_error='coldstart_timeout'
		 WHERE dispatch_id='spawn-cancelled-requeue:lane-streak-3:g5'`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
		opts.Now = now
		res, err = l.ReconcileLanes(ctx, opts)
		if err != nil || len(res.Errors) != 0 {
			t.Fatalf("cap pass %d err=%v errors=%v", i, err, res.Errors)
		}
		if row := reconcileRowByLane(res.Rows, "lane-streak-3"); row.Requeued {
			t.Fatalf("cap pass %d requeued past MaxAttempts: %+v", i, row)
		}
	}
	var total int
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT count(*) FROM lane_queue WHERE lane_id='lane-streak-3'`).Scan(&total); err != nil || total != 5 {
		t.Fatalf("lane-streak-3 ticket count=%d err=%v want 5", total, err)
	}
	lane, err := l.Get(ctx, "lane-streak-3")
	if err != nil {
		t.Fatal(err)
	}
	if evidenceString(lane.Evidence, "spawn_cancelled_requeue_exhausted") == "" {
		t.Fatalf("exhausted evidence missing: %v", lane.Evidence)
	}
	events, err = l.ListLaneEvents(ctx, "lane-streak-3", 50)
	if err != nil {
		t.Fatal(err)
	}
	exhausted := 0
	for _, ev := range events {
		if ev.Kind == "spawn_cancelled_requeue_exhausted" {
			exhausted++
		}
	}
	if exhausted != 1 {
		t.Fatalf("exhausted events=%d want exactly 1 (idempotent)", exhausted)
	}
}
