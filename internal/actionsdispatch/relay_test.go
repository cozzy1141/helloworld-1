package actionsdispatch

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// actions-session-relay 红测: change_kind=resilience 必需 集成/混沌/回归(+单元/契约)。
// S1 happy 跨 session 接力; S2 boundary attempt/6h墙/空checkpoint;
// S3 error 僵死 watchdog cancel; S4 wiring envelope 样本入账号投影;
// S5 regression 429 换账号/短任务不误触发; S9-S11 执行机内存面。

func relayCP() *Checkpoint {
	return &Checkpoint{TaskID: "relay-1", Phase: "green",
		Done: []string{"red test frozen"}, Blocked: []string{"none"},
		Next: []string{"implement relay"}, PatchRef: "artifact:session-relay-1/patch.diff",
		Attempt: 1, UpdatedAt: time.Unix(1799000000, 0).UTC()}
}

func TestCheckpointParseValidateRebuild(t *testing.T) {
	raw := []byte(`{"task_id":"relay-1","phase":"green","done":["a"],"blocked":[],"next":["b"],"patch_ref":"artifact:x/patch.diff","attempt":1,"updated_at":"2027-01-02T08:00:00Z"}`)
	cp, err := ParseCheckpoint(raw)
	if err != nil {
		t.Fatal(err)
	}
	ctx, err := cp.RebuildContext("# task book\nDo the thing.")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"relay-1", "green", "不要重做", "a", "b", "artifact:x/patch.diff", "Do the thing"} {
		if !strings.Contains(ctx, want) {
			t.Fatalf("rebuild context missing %q:\n%s", want, ctx)
		}
	}
	bad := []string{
		`{"task_id":"../evil","phase":"green","done":[],"blocked":[],"next":["b"],"attempt":1,"updated_at":"2027-01-02T08:00:00Z"}`,
		`{"task_id":"relay-1","phase":"purple","done":[],"blocked":[],"next":["b"],"attempt":1,"updated_at":"2027-01-02T08:00:00Z"}`,
		`{"task_id":"relay-1","phase":"green","done":[],"blocked":[],"next":[],"attempt":1,"updated_at":"2027-01-02T08:00:00Z"}`,
		`{"task_id":"relay-1","phase":"green","done":[],"blocked":[],"next":["b"],"attempt":4,"updated_at":"2027-01-02T08:00:00Z"}`,
		`{"task_id":"relay-1","phase":"green","done":[],"blocked":[],"next":["b"],"attempt":1,"updated_at":"2027-01-02T08:00:00Z","surprise":1}`,
		`{"task_id":"relay-1","phase":"green","done":[" "],"blocked":[],"next":["b"],"attempt":1,"updated_at":"2027-01-02T08:00:00Z"}`,
		`not json`,
	}
	for _, b := range bad {
		if _, err := ParseCheckpoint([]byte(b)); err == nil {
			t.Fatalf("invalid checkpoint accepted: %s", b)
		}
	}
	// phase=done may have empty next
	done := *relayCP()
	done.Phase, done.Next = "done", nil
	if err := done.Validate(); err != nil {
		t.Fatal(err)
	}
	if _, err := relayCP().RebuildContext("  "); err == nil {
		t.Fatal("empty task book accepted for successor")
	}
}

func TestDecideRelaySuccessorAndCaps(t *testing.T) {
	for _, sig := range []RelaySignal{SignalEnvelopeMissing, SignalCancelled, SignalTimeout} {
		d := DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: sig, Checkpoint: relayCP()})
		if d.Action != "successor" || d.NextAttempt != 2 || d.SwitchAccount {
			t.Fatalf("sig=%s decision=%+v", sig, d)
		}
		joined := strings.Join(d.Keywords, ",")
		if !strings.Contains(joined, "relay_checkpoint") || !strings.Contains(joined, "relay_successor_dispatch") {
			t.Fatalf("keywords=%v", d.Keywords)
		}
	}
	// attempt 达 3 不派第四发
	d := DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 3, Signal: SignalTimeout, Checkpoint: relayCP()})
	if d.Action != "blocked_escalate" {
		t.Fatalf("attempt cap: %+v", d)
	}
	// 3 轮无新句柄升级
	d = DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: SignalEnvelopeMissing, Checkpoint: relayCP(), RoundsWithoutHandle: 3})
	if d.Action != "blocked_escalate" {
		t.Fatalf("no-handle cap: %+v", d)
	}
	// 空 checkpoint 不派空白 successor
	d = DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: SignalCancelled})
	if d.Action != "blocked_escalate" || !strings.Contains(d.Reason, "checkpoint") {
		t.Fatalf("empty checkpoint: %+v", d)
	}
	// done 不接力
	d = DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: SignalDone, Checkpoint: relayCP()})
	if d.Action != "none" {
		t.Fatalf("done: %+v", d)
	}
}

func TestDecideRelaySwitchAccountAndWall(t *testing.T) {
	for _, sig := range []RelaySignal{SignalRateLimited, SignalQuota, SignalWall6h} {
		d := DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: sig, Checkpoint: relayCP(), AlternateAccount: true})
		if d.Action != "switch_account_successor" || !d.SwitchAccount || d.NextAttempt != 2 {
			t.Fatalf("sig=%s %+v", sig, d)
		}
		d = DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: sig, Checkpoint: relayCP()})
		if d.Action != "blocked_escalate" {
			t.Fatalf("sig=%s no alternate %+v", sig, d)
		}
	}
	// 6h 墙边界: 359min running 只预热, 360 必触发换账号接力; 329 不预热
	d := DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: SignalRunning, Checkpoint: relayCP(), ElapsedMinutes: 329, AlternateAccount: true})
	if d.Action != "none" || d.Prewarm {
		t.Fatalf("329min %+v", d)
	}
	d = DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: SignalRunning, Checkpoint: relayCP(), ElapsedMinutes: 359, AlternateAccount: true})
	if d.Action != "prewarm" || !d.Prewarm {
		t.Fatalf("359min %+v", d)
	}
	d = DecideRelay(RelayInput{TaskID: "relay-1", Attempt: 1, Signal: SignalRunning, Checkpoint: relayCP(), ElapsedMinutes: 360, AlternateAccount: true})
	if d.Action != "switch_account_successor" {
		t.Fatalf("360min %+v", d)
	}
}

func TestDecideWatchdogZombieCancel(t *testing.T) {
	now := time.Unix(1799000000, 0).UTC()
	base := WatchdogInput{TaskID: "relay-1", RunID: 42, Status: "in_progress", Now: now,
		LastCheckpointAt: now.Add(-31 * time.Minute), Threshold: 30 * time.Minute}
	d := DecideWatchdog(base)
	if d.Action != "cancel_then_relay" || !d.RelayAfterCancelConfirm ||
		!strings.Contains(strings.Join(d.Keywords, ","), "relay_watchdog_cancel") {
		t.Fatalf("zombie %+v", d)
	}
	// 恰达阈值不误杀; 字节在增长不杀; 非 in_progress 不杀; 无时间戳 UNKNOWN
	base.LastCheckpointAt = now.Add(-30 * time.Minute)
	if d = DecideWatchdog(base); d.Action != "none" {
		t.Fatalf("at threshold %+v", d)
	}
	base.LastCheckpointAt = now.Add(-2 * time.Hour)
	base.BytesGrowing = true
	if d = DecideWatchdog(base); d.Action != "none" {
		t.Fatalf("growing %+v", d)
	}
	base.BytesGrowing, base.Status = false, "completed"
	if d = DecideWatchdog(base); d.Action != "none" {
		t.Fatalf("completed %+v", d)
	}
	base.Status, base.LastCheckpointAt, base.RunStartedAt = "in_progress", time.Time{}, time.Time{}
	if d = DecideWatchdog(base); d.Action != "unknown" {
		t.Fatalf("missing timestamps %+v", d)
	}
	// 无 checkpoint 时以 run 启动时间为最后活动面
	base.RunStartedAt = now.Add(-31 * time.Minute)
	if d = DecideWatchdog(base); d.Action != "cancel_then_relay" {
		t.Fatalf("started fallback %+v", d)
	}
}

func TestParallelLimitFormula(t *testing.T) {
	// floor(14000*0.7/1000)=9
	r := ParallelLimit(14000, 1000, 3, 0.7)
	if r.State != "ok" || r.Limit != 9 {
		t.Fatalf("formula %+v", r)
	}
	// 样本不足 UNKNOWN, 不编上限
	for _, tc := range [][3]int64{{14000, 1000, 2}, {0, 1000, 5}, {14000, 0, 5}} {
		r = ParallelLimit(tc[0], tc[1], int(tc[2]), 0.7)
		if r.State != "UNKNOWN" || r.Limit != 0 {
			t.Fatalf("insufficient %v %+v", tc, r)
		}
	}
	// 安全系数缺省 0.7; 上限封顶 32; 至少 1
	if r = ParallelLimit(14000, 1000, 3, 0); r.Limit != 9 || r.SafetyFactor != 0.7 {
		t.Fatalf("default safety %+v", r)
	}
	if r = ParallelLimit(1000000, 100, 3, 0.7); r.Limit != 32 {
		t.Fatalf("cap %+v", r)
	}
	if r = ParallelLimit(500, 1000, 3, 0.7); r.Limit != 1 {
		t.Fatalf("floor min %+v", r)
	}
}

// S4 wiring: envelope 执行机样本经 Dispatcher 全链入账号投影, parallel
// 上限样本不足保持 UNKNOWN; successor 派发任务书带 checkpoint 重建上下文。
func TestDispatchSuccessorWiringAndRunnerSample(t *testing.T) {
	var pushedBook string
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case r.Method == http.MethodPut && strings.Contains(p, "/contents/tasks/"):
			var body struct {
				Content string `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			raw, _ := base64.StdEncoding.DecodeString(body.Content)
			pushedBook = string(raw)
			w.WriteHeader(201)
			fmt.Fprint(w, `{"commit":{"sha":"abc123head"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"workflow_runs":[{"id":4242,"status":"completed","conclusion":"success","head_sha":"abc123head","html_url":"https://example/run/4242"}]}`)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"artifacts":[{"id":7,"name":"session-relay-1","archive_download_url":"http://`+r.Host+`/dl/7"}]}`)
		case p == "/dl/7":
			var buf bytes.Buffer
			zw := zip.NewWriter(&buf)
			fw, _ := zw.Create("envelope.json")
			fmt.Fprint(fw, `{"task_id":"relay-1","verdict":"done","runner_mem_total_mb":16000,"runner_mem_avail_mb":14000,"runner_cpu_cores":4,"session_rss_peak_mb":1000}`)
			_ = zw.Close()
			_, _ = w.Write(buf.Bytes())
		default:
			w.WriteHeader(404)
		}
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	store := NewStore(filepath.Join(t.TempDir(), "a.json"))
	if _, err := store.Add(testAccount("cozzy1141")); err != nil {
		t.Fatal(err)
	}
	d := &Dispatcher{Store: store, GitHubBase: srv.URL, PollInterval: time.Millisecond, MaxPolls: 5,
		ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) { return "tok", nil }}
	res, err := d.DispatchSuccessor(context.Background(), "relay-1", "# task\nDo it.", *relayCP())
	if err != nil || res.Verdict != "done" {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if !strings.Contains(pushedBook, "relay_checkpoint") || !strings.Contains(pushedBook, "不要重做") {
		t.Fatalf("successor task book lacks checkpoint context:\n%s", pushedBook)
	}
	if res.Runner == nil || res.Runner.MemAvailMB != 14000 || res.Runner.SessionRSSPeakMB != 1000 {
		t.Fatalf("runner sample not in result: %+v", res.Runner)
	}
	if res.ParallelLimit == nil || res.ParallelLimit.State != "UNKNOWN" {
		t.Fatalf("single sample must stay UNKNOWN: %+v", res.ParallelLimit)
	}
	list, _ := store.List()
	a := list[0]
	if a.LastRunnerMemAvailMB == nil || *a.LastRunnerMemAvailMB != 14000 ||
		a.LastSessionRSSPeakMB == nil || *a.LastSessionRSSPeakMB != 1000 ||
		a.LastParallelLimitState != "UNKNOWN" || a.RunnerSamples != 1 {
		t.Fatalf("account projection missing runner sample: %+v", a)
	}
	if _, err := d.DispatchSuccessor(context.Background(), "relay-1", "# task", Checkpoint{}); err == nil {
		t.Fatal("blank checkpoint successor dispatched")
	}
}
