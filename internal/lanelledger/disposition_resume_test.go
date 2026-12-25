package lanelledger

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestJudgeDispositionResume(t *testing.T) {
	base := Lane{LaneID: "l1", ExternalID: "ext-1", Folder: "/work/bridge"}
	cases := []struct {
		name string
		lane Lane
		ref  string
		on   bool
		want string
	}{
		{"ok", base, "tasks/l1.md", true, "execute"},
		{"off", base, "tasks/l1.md", false, "kill_switch_off:BRIDGE_DISPOSITION_RESUME"},
		{"noext", Lane{LaneID: "l1", Folder: "/work/bridge"}, "tasks/l1.md", true, "external_missing"},
		{"noref", base, "", true, "prompt_ref_missing"},
		{"nofolder", Lane{LaneID: "l1", ExternalID: "ext-1"}, "tasks/l1.md", true, "folder_missing"},
	}
	for _, c := range cases {
		if got := judgeDispositionResume(c.lane, c.ref, c.on); got != c.want {
			t.Fatalf("%s judge=%q want %q", c.name, got, c.want)
		}
	}
}

func registerSilentLane(t *testing.T, l *Ledger, dir, laneID string, now time.Time) {
	t.Helper()
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	src, err := os.ReadFile(filepath.Join("..", "..", "scripts", "acceptance",
		"lane-interrupt-rootfix-20261222", "fixtures", "end_turn_tool_zero_text.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	tr := filepath.Join(root, "ext-"+laneID+".jsonl")
	if err := os.WriteFile(tr, src, 0o644); err != nil {
		t.Fatal(err)
	}
	mtime := now.Add(-4 * time.Minute)
	if err := os.Chtimes(tr, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-2 * time.Hour).UnixMilli()
	if _, err := l.Register(t.Context(), RegisterInput{
		LaneID: laneID, State: StateRunning, ExternalID: "ext-" + laneID,
		Folder: "/work/bridge", TranscriptPath: tr,
		Metadata:  map[string]any{"prompt_ref": "tasks/" + laneID + ".md"},
		CreatedAt: old, QueuedAt: old, DispatchedAt: old, UpdatedAt: old,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(t.Context(), laneID, func(x *Lane) error {
		x.HeartbeatBytes = int64(len(src))
		x.HeartbeatMtime = mtime.UnixMilli()
		x.LastProgressAt, x.HeartbeatAt, x.UpdatedAt = mtime.UnixMilli(), mtime.UnixMilli(), old
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestDispositionResumeExecutesTicketNotTerminalIdempotent(t *testing.T) {
	t.Setenv("BRIDGE_DISPOSITION_RESUME", "on")
	l, dir := testLedger(t)
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	registerSilentLane(t, l, dir, "lane-disp-resume2", now)
	for pass := 0; pass < 2; pass++ {
		res := dispReconcile(t, l, dispOpts(now, dir))
		row := reconcileRowByLane(res.Rows, "lane-disp-resume2")
		if row.Class != "silent_length" || row.Disposition != "resume" || !row.DispositionExecuted {
			t.Fatalf("pass %d row=%+v want silent_length/resume/executed", pass, row)
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
	}
	if n := dispQueueCount(t, l, "lane-disp-resume2"); n != 1 {
		t.Fatalf("queue=%d want exactly 1 resume ticket", n)
	}
	lane, err := l.Get(t.Context(), "lane-disp-resume2")
	if err != nil {
		t.Fatal(err)
	}
	if CanonicalState(lane.State) == StateAbandoned {
		t.Fatalf("resume must not move session to abandoned, state=%q", lane.State)
	}
	var payload string
	if err := l.store.SQL().QueryRowContext(t.Context(),
		`SELECT payload_json FROM lane_queue WHERE lane_id=?`, "lane-disp-resume2").Scan(&payload); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(payload, `"disposition":"resume"`) {
		t.Fatalf("payload=%s want disposition resume", payload)
	}
}
