package lanelledger

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Disposition executor minimal slice:
//   - abandon persists at StallAfter but only executes at ZombieAfter
//     (terminal state + successor ticket via the shared requeue path,
//     successor enqueued before the terminal transition);
//   - BRIDGE_DISPOSITION_ABANDON defaults off, explicit =on enables;
//   - empty prompt_ref / empty Folder skip visibly, never enqueue a
//     poison ticket, never move to terminal, retry next pass;
//   - resume/split_race only record a not_implemented skipped row.

func dispOpts(now time.Time, dir string) ReconcileOptions {
	return ReconcileOptions{
		Now: now, TranscriptRoot: filepath.Join(dir, "transcripts"),
		InboxRoot:  filepath.Join(dir, "inbox"),
		SpawnAfter: 10 * time.Minute, StallAfter: 10 * time.Minute, ZombieAfter: 90 * time.Minute,
		SkipQueueSync: true, SkipDispatchSync: true, SkipTaskSync: true, SkipCodegSync: true,
		DisableSettle: true, DisableEvaluate: true,
	}
}

func dispReconcile(t *testing.T, l *Ledger, opts ReconcileOptions) LaneReconcileResult {
	t.Helper()
	res, err := l.ReconcileLanes(t.Context(), opts)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Errors) != 0 {
		t.Fatalf("reconcile errors: %v", res.Errors)
	}
	return res
}

func dispEventCount(t *testing.T, l *Ledger, laneID, kind string) int {
	t.Helper()
	evs, err := l.ListLaneEvents(t.Context(), laneID, 100)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, e := range evs {
		if e.Kind == kind {
			n++
		}
	}
	return n
}

func dispQueueCount(t *testing.T, l *Ledger, laneID string) int {
	t.Helper()
	var n int
	if err := l.store.SQL().QueryRowContext(t.Context(),
		`SELECT count(*) FROM lane_queue WHERE lane_id=?`, laneID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// registerStallLane registers a running session quiet for `quiet`
// (stall_zombie -> disposition abandon). Empty promptRef/folder register
// no prompt reference / no working dir.
func registerStallLane(t *testing.T, l *Ledger, laneID, promptRef, folder string, quiet time.Duration, now time.Time) {
	t.Helper()
	ctx := t.Context()
	old := now.Add(-quiet).UnixMilli()
	in := RegisterInput{
		LaneID: laneID, State: StateRunning, ExternalID: "ext-" + laneID,
		Folder: folder, CreatedAt: old, QueuedAt: old,
		DispatchedAt: old, UpdatedAt: old,
	}
	if promptRef != "" {
		in.Metadata = map[string]any{"prompt_ref": promptRef}
	}
	if _, err := l.Register(ctx, in); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(ctx, laneID, func(x *Lane) error {
		x.HeartbeatMtime, x.LastProgressAt, x.HeartbeatAt, x.UpdatedAt = old, old, old, old
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestDispositionAbandonExecutesTerminalAndSuccessorIdempotent(t *testing.T) {
	t.Setenv("BRIDGE_DISPOSITION_ABANDON", "on")
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	registerStallLane(t, l, "lane-disp-abandon", "tasks/disp-abandon.md", "/work/bridge", 2*time.Hour, now)

	res := dispReconcile(t, l, dispOpts(now, dir))
	row := reconcileRowByLane(res.Rows, "lane-disp-abandon")
	if row.Class != "stall_zombie" || row.Disposition != "abandon" || !row.Requeued ||
		row.State != StateAbandoned || !row.DispositionExecuted || row.DispositionSkipped {
		t.Fatalf("abandon row=%+v want stall_zombie/abandon/requeued/abandoned/executed", row)
	}
	lane, err := l.Get(ctx, "lane-disp-abandon")
	if err != nil {
		t.Fatal(err)
	}
	if CanonicalState(lane.State) != StateAbandoned {
		t.Fatalf("lane state=%q want abandoned (terminal)", lane.State)
	}
	if got := evidenceString(lane.Evidence, "disposition_executed"); got != "disposition-abandon:lane-disp-abandon" {
		t.Fatalf("disposition_executed=%q want dispatch id evidence=%v", got, lane.Evidence)
	}
	var promptRef, state, payload string
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COALESCE(prompt_ref,''), state, COALESCE(payload_json,'') FROM lane_queue WHERE dispatch_id=?`,
		"disposition-abandon:lane-disp-abandon").Scan(&promptRef, &state, &payload); err != nil {
		t.Fatalf("successor ticket: %v", err)
	}
	if promptRef != "tasks/disp-abandon.md" || state != "queued" || !strings.Contains(payload, `"disposition":"abandon"`) {
		t.Fatalf("successor prompt_ref=%q state=%q payload=%s", promptRef, state, payload)
	}
	if n := dispEventCount(t, l, "lane-disp-abandon", "disposition_executed"); n != 1 {
		t.Fatalf("disposition_executed events=%d want 1", n)
	}
	if n := dispEventCount(t, l, "lane-disp-abandon", "requeue"); n != 1 {
		t.Fatalf("requeue events=%d want 1", n)
	}

	// Second pass: executed guard, no duplicate ticket/terminal row.
	now = now.Add(time.Minute)
	l.opts.Now = func() time.Time { return now }
	res = dispReconcile(t, l, dispOpts(now, dir))
	row = reconcileRowByLane(res.Rows, "lane-disp-abandon")
	if row.Requeued || row.DispositionExecuted {
		t.Fatalf("second pass executed again: %+v", row)
	}
	if n := dispQueueCount(t, l, "lane-disp-abandon"); n != 1 {
		t.Fatalf("second pass lane_queue count=%d want 1", n)
	}
	if n := dispEventCount(t, l, "lane-disp-abandon", "disposition_executed"); n != 1 {
		t.Fatalf("second pass disposition_executed events=%d want 1", n)
	}
	if n := dispEventCount(t, l, "lane-disp-abandon", "disposition"); n != 1 {
		t.Fatalf("second pass disposition events=%d want 1", n)
	}
}

// Disposition persists at StallAfter (10m) but execution waits for
// ZombieAfter (90m): 10-90m must not execute and must not even write a
// skipped row (a long tool call is not a zombie yet). Crossing 90m then
// executes on a later pass, past persistDisposition's early return.
func TestDispositionAbandonWaitsForZombieThreshold(t *testing.T) {
	t.Setenv("BRIDGE_DISPOSITION_ABANDON", "on")
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	registerStallLane(t, l, "lane-disp-early", "tasks/disp-early.md", "/work/bridge", 30*time.Minute, now)

	res := dispReconcile(t, l, dispOpts(now, dir))
	row := reconcileRowByLane(res.Rows, "lane-disp-early")
	if row.Class != "stall_zombie" || row.Disposition != "abandon" || row.Requeued ||
		row.DispositionExecuted || row.DispositionSkipped {
		t.Fatalf("30m row=%+v want stall_zombie/abandon persisted, not executed/skipped", row)
	}
	lane, err := l.Get(ctx, "lane-disp-early")
	if err != nil {
		t.Fatal(err)
	}
	if CanonicalState(lane.State) == StateAbandoned {
		t.Fatalf("30m quiet must not abandon, state=%q", lane.State)
	}
	if n := dispQueueCount(t, l, "lane-disp-early"); n != 0 {
		t.Fatalf("30m lane_queue count=%d want 0", n)
	}
	if n := dispEventCount(t, l, "lane-disp-early", "disposition_skipped"); n != 0 {
		t.Fatalf("30m disposition_skipped events=%d want 0", n)
	}
	if n := dispEventCount(t, l, "lane-disp-early", "disposition"); n != 1 {
		t.Fatalf("30m disposition events=%d want 1 (persisted)", n)
	}

	now = now.Add(61 * time.Minute) // quiet 91m >= ZombieAfter
	l.opts.Now = func() time.Time { return now }
	res = dispReconcile(t, l, dispOpts(now, dir))
	row = reconcileRowByLane(res.Rows, "lane-disp-early")
	if !row.Requeued || !row.DispositionExecuted || row.State != StateAbandoned {
		t.Fatalf("91m row=%+v want executed/abandoned", row)
	}
	if n := dispQueueCount(t, l, "lane-disp-early"); n != 1 {
		t.Fatalf("91m lane_queue count=%d want 1", n)
	}
}

// A session already terminal abandoned with a persisted abandon
// disposition (persist-only era) still gets its successor exactly once.
func TestDispositionAbandonTerminalSessionGetsSuccessorOnce(t *testing.T) {
	t.Setenv("BRIDGE_DISPOSITION_ABANDON", "on")
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-2 * time.Hour).UnixMilli()
	if _, err := l.Register(ctx, RegisterInput{
		LaneID: "lane-disp-terminal", State: StateAbandoned, ExternalID: "ext-terminal",
		Folder: "/work/bridge", CreatedAt: old, DispatchedAt: old, UpdatedAt: old,
		Metadata: map[string]any{"prompt_ref": "tasks/disp-terminal.md"},
		Evidence: map[string]any{
			"disposition": "abandon", "disposition_at_ms": old, "disposition_class": "stall_zombie",
		},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(ctx, "lane-disp-terminal", func(x *Lane) error {
		x.HeartbeatMtime, x.LastProgressAt, x.HeartbeatAt = old, old, old
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	res := dispReconcile(t, l, dispOpts(now, dir))
	row := reconcileRowByLane(res.Rows, "lane-disp-terminal")
	if row.Disposition != "abandon" || !row.Requeued || !row.DispositionExecuted {
		t.Fatalf("terminal abandon row=%+v want abandon/requeued/executed", row)
	}
	var promptRef string
	if err := l.store.SQL().QueryRowContext(ctx,
		`SELECT COALESCE(prompt_ref,'') FROM lane_queue WHERE dispatch_id=?`,
		"disposition-abandon:lane-disp-terminal").Scan(&promptRef); err != nil {
		t.Fatalf("successor ticket: %v", err)
	}
	if promptRef != "tasks/disp-terminal.md" {
		t.Fatalf("successor prompt_ref=%q", promptRef)
	}
	now = now.Add(time.Minute)
	l.opts.Now = func() time.Time { return now }
	res = dispReconcile(t, l, dispOpts(now, dir))
	if r := reconcileRowByLane(res.Rows, "lane-disp-terminal"); r.Requeued || r.DispositionExecuted {
		t.Fatalf("second pass executed again: %+v", r)
	}
	if n := dispQueueCount(t, l, "lane-disp-terminal"); n != 1 {
		t.Fatalf("lane_queue count=%d want 1", n)
	}
	if n := dispEventCount(t, l, "lane-disp-terminal", "disposition_executed"); n != 1 {
		t.Fatalf("disposition_executed events=%d want 1", n)
	}
}

func TestDispositionAbandonMissingPromptOrFolderSkippedVisibleIdempotent(t *testing.T) {
	t.Setenv("BRIDGE_DISPOSITION_ABANDON", "on")
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	registerStallLane(t, l, "lane-disp-noprompt", "", "/work/bridge", 2*time.Hour, now)
	registerStallLane(t, l, "lane-disp-nofolder", "tasks/disp-nofolder.md", "", 2*time.Hour, now)
	wantReason := map[string]string{
		"lane-disp-noprompt": "prompt_ref_missing",
		"lane-disp-nofolder": "folder_missing",
	}
	for pass := 0; pass < 2; pass++ {
		res := dispReconcile(t, l, dispOpts(now, dir))
		for laneID, reason := range wantReason {
			row := reconcileRowByLane(res.Rows, laneID)
			if row.Class != "stall_zombie" || row.Disposition != "abandon" || row.Requeued ||
				row.DispositionExecuted || !row.DispositionSkipped || row.DispositionSkipReason != reason {
				t.Fatalf("pass %d %s row=%+v want skipped reason=%s", pass, laneID, row, reason)
			}
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
	}
	for laneID, reason := range wantReason {
		lane, err := l.Get(ctx, laneID)
		if err != nil {
			t.Fatal(err)
		}
		if CanonicalState(lane.State) == StateAbandoned {
			t.Fatalf("%s must stay non-terminal for retry, state=%q", laneID, lane.State)
		}
		if got := evidenceString(lane.Evidence, "disposition_execution_reason"); got != reason {
			t.Fatalf("%s disposition_execution_reason=%q want %s evidence=%v", laneID, got, reason, lane.Evidence)
		}
		if got := evidenceString(lane.Evidence, "disposition_skipped"); got == "" {
			t.Fatalf("%s disposition_skipped evidence marker missing: %v", laneID, lane.Evidence)
		}
		if n := dispQueueCount(t, l, laneID); n != 0 {
			t.Fatalf("%s lane_queue count=%d want 0 (poison ticket must not enqueue)", laneID, n)
		}
		if n := dispEventCount(t, l, laneID, "disposition_skipped"); n != 1 {
			t.Fatalf("%s disposition_skipped events=%d want exactly 1 across two passes", laneID, n)
		}
		evs, err := l.ListLaneEvents(ctx, laneID, 20)
		if err != nil {
			t.Fatal(err)
		}
		found := false
		for _, e := range evs {
			if e.Kind == "disposition_skipped" && strings.Contains(e.Reason, reason) {
				found = true
			}
		}
		if !found {
			t.Fatalf("%s skipped event with %s reason missing: %+v", laneID, reason, evs)
		}
	}
}

func TestDispositionResumeSplitNotImplementedVisibleNoEnqueue(t *testing.T) {
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	fixtures := map[string]struct{ laneID, file, wantClass, wantAction, wantReason string }{
		"silent": {"lane-disp-resume", "end_turn_tool_zero_text.jsonl", "silent_length", "resume", "kill_switch_off:BRIDGE_DISPOSITION_RESUME"},
		"repeat": {"lane-disp-split", "repetition_tool_loop.jsonl", "repetition", "split_race", "kill_switch_off:BRIDGE_DISPOSITION_SPLIT"},
	}
	old := now.Add(-2 * time.Hour).UnixMilli()
	mtime := now.Add(-4 * time.Minute)
	for _, fx := range fixtures {
		src, err := os.ReadFile(filepath.Join("..", "..", "scripts", "acceptance",
			"lane-interrupt-rootfix-20261222", "fixtures", fx.file))
		if err != nil {
			t.Fatal(err)
		}
		tr := filepath.Join(root, "ext-"+fx.laneID+".jsonl")
		if err := os.WriteFile(tr, src, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(tr, mtime, mtime); err != nil {
			t.Fatal(err)
		}
		if _, err := l.Register(ctx, RegisterInput{
			LaneID: fx.laneID, State: StateRunning, ExternalID: "ext-" + fx.laneID,
			Folder: "/work/bridge", TranscriptPath: tr,
			Metadata:  map[string]any{"prompt_ref": "tasks/" + fx.laneID + ".md"},
			CreatedAt: old, QueuedAt: old, DispatchedAt: old, UpdatedAt: old,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := l.touchLane(ctx, fx.laneID, func(x *Lane) error {
			x.HeartbeatBytes = int64(len(src))
			x.HeartbeatMtime = mtime.UnixMilli()
			x.LastProgressAt, x.HeartbeatAt, x.UpdatedAt = mtime.UnixMilli(), mtime.UnixMilli(), old
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	for pass := 0; pass < 2; pass++ {
		res := dispReconcile(t, l, dispOpts(now, dir))
		for _, fx := range fixtures {
			row := reconcileRowByLane(res.Rows, fx.laneID)
			if row.Class != fx.wantClass || row.Disposition != fx.wantAction || row.Requeued ||
				row.DispositionExecuted || !row.DispositionSkipped || row.DispositionSkipReason != fx.wantReason {
				t.Fatalf("pass %d %s row=%+v want %s/%s skipped not_implemented", pass, fx.laneID, row, fx.wantClass, fx.wantAction)
			}
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
	}
	for _, fx := range fixtures {
		lane, err := l.Get(ctx, fx.laneID)
		if err != nil {
			t.Fatal(err)
		}
		if CanonicalState(lane.State) == StateAbandoned {
			t.Fatalf("%s must not be abandoned by unimplemented disposition", fx.laneID)
		}
		if got := evidenceString(lane.Evidence, "disposition_execution_reason"); got != fx.wantReason {
			t.Fatalf("%s disposition_execution_reason=%q want %s evidence=%v", fx.laneID, got, fx.wantReason, lane.Evidence)
		}
		if n := dispQueueCount(t, l, fx.laneID); n != 0 {
			t.Fatalf("%s lane_queue count=%d want 0", fx.laneID, n)
		}
		if n := dispEventCount(t, l, fx.laneID, "disposition_skipped"); n != 1 {
			t.Fatalf("%s disposition_skipped events=%d want exactly 1 across two passes", fx.laneID, n)
		}
		if n := dispEventCount(t, l, fx.laneID, "disposition_executed"); n != 0 {
			t.Fatalf("%s disposition_executed events=%d want 0 (must not pretend execution)", fx.laneID, n)
		}
	}
}

// BRIDGE_DISPOSITION_ABANDON defaults off (landing != enable): a zombie
// only records a visible skipped row; flipping =on then executes on a
// later pass (the skipped marker must not swallow the retry).
func TestDispositionAbandonDefaultOffThenEnableExecutes(t *testing.T) {
	t.Setenv("BRIDGE_DISPOSITION_ABANDON", "")
	l, dir := testLedger(t)
	ctx := t.Context()
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	if err := os.MkdirAll(filepath.Join(dir, "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	registerStallLane(t, l, "lane-disp-defaultoff", "tasks/disp-off.md", "/work/bridge", 2*time.Hour, now)
	for pass := 0; pass < 2; pass++ {
		res := dispReconcile(t, l, dispOpts(now, dir))
		row := reconcileRowByLane(res.Rows, "lane-disp-defaultoff")
		if row.Disposition != "abandon" || row.Requeued || row.DispositionExecuted ||
			!row.DispositionSkipped || !strings.Contains(row.DispositionSkipReason, "kill_switch") {
			t.Fatalf("pass %d default-off row=%+v want skipped kill_switch*", pass, row)
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
	}
	lane, err := l.Get(ctx, "lane-disp-defaultoff")
	if err != nil {
		t.Fatal(err)
	}
	if CanonicalState(lane.State) == StateAbandoned {
		t.Fatalf("default off must not abandon, state=%q", lane.State)
	}
	if n := dispQueueCount(t, l, "lane-disp-defaultoff"); n != 0 {
		t.Fatalf("lane_queue count=%d want 0", n)
	}
	if n := dispEventCount(t, l, "lane-disp-defaultoff", "disposition_skipped"); n != 1 {
		t.Fatalf("disposition_skipped events=%d want exactly 1 across two passes", n)
	}

	if err := os.Setenv("BRIDGE_DISPOSITION_ABANDON", "on"); err != nil {
		t.Fatal(err)
	}
	res := dispReconcile(t, l, dispOpts(now, dir))
	row := reconcileRowByLane(res.Rows, "lane-disp-defaultoff")
	if !row.Requeued || !row.DispositionExecuted || row.State != StateAbandoned {
		t.Fatalf("after =on row=%+v want executed/abandoned", row)
	}
	if n := dispQueueCount(t, l, "lane-disp-defaultoff"); n != 1 {
		t.Fatalf("after =on lane_queue count=%d want 1", n)
	}
}

func TestDispositionAbandonDispatchIDLongLaneHashed(t *testing.T) {
	long := strings.Repeat("x", 128)
	got := dispositionAbandonDispatchID(long)
	if len(got) > 128 {
		t.Fatalf("dispatch id len=%d >128: %q", len(got), got)
	}
	if !strings.HasPrefix(got, "disposition-abandon:") || got == dispositionAbandonDispatchID(strings.Repeat("y", 128)) {
		t.Fatalf("hashed dispatch id=%q want stable disposition-abandon:<sha256-16hex>", got)
	}
	if got != dispositionAbandonDispatchID(long) {
		t.Fatalf("dispatch id not deterministic: %q", got)
	}
	if short := dispositionAbandonDispatchID("lane-1"); short != "disposition-abandon:lane-1" {
		t.Fatalf("short dispatch id=%q", short)
	}
}
