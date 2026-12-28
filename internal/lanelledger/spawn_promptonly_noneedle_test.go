package lanelledger

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// C2: prompt-only transcript evidence alone must trigger a successor.
// The error text of a queue-exhausted session is not guaranteed to carry
// any needle (queue_exhausted/prompt-only/...); stock 8554-8563 error
// text was never sampled, so classification must not depend on it.
// Counterexamples stay terminal: generic cancelled with agent output.
func TestSpawnPromptOnlyNoNeedleRequeued(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-30 * time.Minute)
	write := func(name, body string) string {
		p := filepath.Join(root, name)
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
		return p
	}
	promptOnly := `{"k":"update","p":{"sessionUpdate":"user_message_chunk","content":{"text":"do the task"}}}` + "\n" +
		`{"k":"turn_end","p":{"stopReason":"cancelled"}}` + "\n"
	withAgent := `{"k":"update","p":{"sessionUpdate":"user_message_chunk","content":{"text":"do the task"}}}` + "\n" +
		`{"k":"update","p":{"sessionUpdate":"agent_message_chunk","content":{"text":"working"}}}` + "\n" +
		`{"k":"turn_end","p":{"stopReason":"cancelled"}}` + "\n"

	cases := []struct {
		laneID, ext, lastErr, body, ref string
		wantRequeue                     bool
	}{
		// No needle anywhere in error text: generic "cancelled" only.
		{"lane-noneedle", "ext-nn", "cancelled", promptOnly, "tasks/nn.md", true},
		// Empty error text entirely.
		{"lane-noerr", "ext-ne", "", promptOnly, "tasks/ne.md", true},
		// Generic cancelled but agent output exists: not prompt-only.
		{"lane-generic-agent", "ext-ga", "cancelled", withAgent, "tasks/ga.md", false},
	}
	for _, c := range cases {
		meta := map[string]any{"prompt_ref": c.ref}
		if c.laneID == "lane-noerr" {
			meta = nil // prompt_ref only on the original cancelled ticket
		}
		if _, err := l.Register(ctx, RegisterInput{
			LaneID: c.laneID, State: StateAbandoned, ExternalID: c.ext,
			LastError:      c.lastErr,
			Folder:         "/work/bridge",
			TranscriptPath: write(c.ext+".jsonl", c.body),
			Metadata:       meta,
			CreatedAt:      old.UnixMilli(), DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
		}); err != nil {
			t.Fatal(err)
		}
		if c.laneID == "lane-noerr" {
			if _, _, err := l.store.EnqueueLane(ctx, bridgedb.LaneEnqueueInput{
				DispatchID: "orig-noerr", LaneID: c.laneID, AgentType: "lane",
				WorkingDir: "/work/bridge", PromptRef: c.ref, MaxAttempts: 5,
			}); err != nil {
				t.Fatal(err)
			}
			if _, err := l.store.SQL().ExecContext(ctx,
				`UPDATE lane_queue SET state='cancelled' WHERE dispatch_id='orig-noerr'`); err != nil {
				t.Fatal(err)
			}
		}
	}
	opts := ReconcileOptions{
		Now: now, TranscriptRoot: root, InboxRoot: filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
	// Two passes so first-observation growth cannot mask the verdict.
	var res LaneReconcileResult
	for i := 0; i < 2; i++ {
		var err error
		res, err = l.ReconcileLanes(ctx, opts)
		if err != nil {
			t.Fatal(err)
		}
		if len(res.Errors) != 0 {
			t.Fatalf("reconcile errors: %v", res.Errors)
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
		opts.Now = now
	}
	for _, c := range cases {
		row := reconcileRowByLane(res.Rows, c.laneID)
		var total int
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT count(*) FROM lane_queue WHERE dispatch_id=?`,
			"spawn-cancelled-requeue:"+c.laneID+":g1").Scan(&total); err != nil {
			t.Fatal(err)
		}
		if c.wantRequeue {
			if row.Class != "spawn_no_ext" || total != 1 {
				t.Fatalf("%s class=%q tickets=%d reason=%q want spawn_no_ext/1 (prompt-only evidence alone)",
					c.laneID, row.Class, total, row.Reason)
			}
			var promptRef string
			if err := l.store.SQL().QueryRowContext(ctx,
				`SELECT COALESCE(prompt_ref,'') FROM lane_queue WHERE dispatch_id=?`,
				"spawn-cancelled-requeue:"+c.laneID+":g1").Scan(&promptRef); err != nil {
				t.Fatal(err)
			}
			if promptRef != c.ref {
				t.Fatalf("%s successor prompt_ref=%q want %q", c.laneID, promptRef, c.ref)
			}
		} else if row.Requeued || total != 0 || row.Class == "spawn_no_ext" {
			t.Fatalf("%s class=%q requeued=%v tickets=%d want terminal/no successor",
				c.laneID, row.Class, row.Requeued, total)
		}
	}
}
