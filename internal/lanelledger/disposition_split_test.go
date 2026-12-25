package lanelledger

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestJudgeDispositionSplit(t *testing.T) {
	cases := []struct {
		name string
		in   SplitJudgeInput
		want string
	}{
		{"execute", SplitJudgeInput{Action: "split_race", StoppedMS: 7200000, ZombieMS: 5400000, Enabled: true, PromptRef: "t.md", Folder: "/work/bridge"}, "execute"},
		{"not_zombie", SplitJudgeInput{Action: "split_race", StoppedMS: 600000, ZombieMS: 5400000, Enabled: true, PromptRef: "t.md", Folder: "/work/bridge"}, "wait"},
		{"kill_switch", SplitJudgeInput{Action: "split_race", StoppedMS: 7200000, ZombieMS: 5400000, PromptRef: "t.md", Folder: "/work/bridge"}, "kill_switch_off:BRIDGE_DISPOSITION_SPLIT"},
		{"no_prompt", SplitJudgeInput{Action: "split_race", StoppedMS: 7200000, ZombieMS: 5400000, Enabled: true, Folder: "/work/bridge"}, "prompt_ref_missing"},
		{"no_folder", SplitJudgeInput{Action: "split_race", StoppedMS: 7200000, ZombieMS: 5400000, Enabled: true, PromptRef: "t.md"}, "folder_missing"},
		{"wrong_action", SplitJudgeInput{Action: "resume", StoppedMS: 7200000, ZombieMS: 5400000, Enabled: true, PromptRef: "t.md", Folder: "/work/bridge"}, "not_implemented"},
	}
	for _, c := range cases {
		if got := JudgeDispositionSplit(c.in); got != c.want {
			t.Fatalf("%s judge=%q want %q", c.name, got, c.want)
		}
	}
}

func registerRepetitionLane(t *testing.T, l *Ledger, dir, laneID string, now time.Time) {
	t.Helper()
	root := filepath.Join(dir, "transcripts")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	src, err := os.ReadFile(filepath.Join("..", "..", "scripts", "acceptance",
		"lane-interrupt-rootfix-20261222", "fixtures", "repetition_tool_loop.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	tr := filepath.Join(root, "ext-"+laneID+".jsonl")
	if err := os.WriteFile(tr, src, 0o644); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-2 * time.Hour)
	if err := os.Chtimes(tr, old, old); err != nil {
		t.Fatal(err)
	}
	if _, err := l.Register(t.Context(), RegisterInput{
		LaneID: laneID, State: StateRunning, ExternalID: "ext-" + laneID,
		Folder: "/work/bridge", TranscriptPath: tr,
		Metadata:  map[string]any{"prompt_ref": "tasks/" + laneID + ".md"},
		CreatedAt: old.UnixMilli(), QueuedAt: old.UnixMilli(),
		DispatchedAt: old.UnixMilli(), UpdatedAt: old.UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := l.touchLane(t.Context(), laneID, func(x *Lane) error {
		x.HeartbeatBytes = int64(len(src))
		x.HeartbeatMtime = old.UnixMilli()
		x.LastProgressAt, x.HeartbeatAt, x.UpdatedAt = old.UnixMilli(), old.UnixMilli(), old.UnixMilli()
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestDispositionSplitExecutesTwoRaceTicketsIdempotent(t *testing.T) {
	t.Setenv("BRIDGE_DISPOSITION_SPLIT", "on")
	l, dir := testLedger(t)
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	registerRepetitionLane(t, l, dir, "lane-disp-split-exec", now)
	for pass := 0; pass < 2; pass++ {
		res := dispReconcile(t, l, dispOpts(now, dir))
		row := reconcileRowByLane(res.Rows, "lane-disp-split-exec")
		if pass == 0 && (row.Class != "repetition" || row.Disposition != "split_race" ||
			!row.DispositionExecuted || row.DispositionSkipped) {
			t.Fatalf("split row=%+v want repetition/split_race/executed", row)
		}
		now = now.Add(time.Minute)
		l.opts.Now = func() time.Time { return now }
	}
	lane, err := l.Get(t.Context(), "lane-disp-split-exec")
	if err != nil {
		t.Fatal(err)
	}
	if CanonicalState(lane.State) != StateAbandoned {
		t.Fatalf("state=%q want abandoned", lane.State)
	}
	if n := dispQueueCount(t, l, "lane-disp-split-exec"); n != 2 {
		t.Fatalf("lane_queue=%d want exactly 2 race tickets evidence=%v", n, lane.Evidence)
	}
	if n := dispEventCount(t, l, "lane-disp-split-exec", "disposition_executed"); n != 1 {
		t.Fatalf("executed events=%d want 1", n)
	}
}

func TestDispositionSplitKillSwitchOffSkipsVisible(t *testing.T) {
	l, dir := testLedger(t)
	now := time.Now()
	l.opts.Now = func() time.Time { return now }
	registerRepetitionLane(t, l, dir, "lane-disp-split-off", now)
	res := dispReconcile(t, l, dispOpts(now, dir))
	row := reconcileRowByLane(res.Rows, "lane-disp-split-off")
	if row.DispositionExecuted || !row.DispositionSkipped ||
		row.DispositionSkipReason != "kill_switch_off:BRIDGE_DISPOSITION_SPLIT" {
		t.Fatalf("row=%+v want skipped kill_switch_off", row)
	}
	if n := dispQueueCount(t, l, "lane-disp-split-off"); n != 0 {
		t.Fatalf("queue=%d want 0", n)
	}
}
