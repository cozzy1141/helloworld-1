package actionsdispatch

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 变异补强: 每条条件边界正反两侧都断言, 杀 CONDITIONALS_NEGATION/BOUNDARY。
func TestCheckpointValidateBoundaries(t *testing.T) {
	now := time.Unix(1799000000, 0).UTC()
	for _, phase := range []string{"ready", "red", "green", "blue", "blocked"} {
		cp := Checkpoint{TaskID: "t-1", Phase: phase, Next: []string{"n"}, Attempt: 3, UpdatedAt: now}
		if err := cp.Validate(); err != nil {
			t.Fatalf("phase %s attempt3: %v", phase, err)
		}
	}
	bads := []Checkpoint{
		{TaskID: "", Phase: "red", Next: []string{"n"}, UpdatedAt: now},
		{TaskID: "t-1", Phase: "red", Next: []string{"n"}, Attempt: -1, UpdatedAt: now},
		{TaskID: "t-1", Phase: "red", Next: []string{"n"}},
		{TaskID: "t-1", Phase: "red", Next: []string{"n"}, PatchRef: "a b", UpdatedAt: now},
		{TaskID: "t-1", Phase: "red", Next: []string{"n"}, PatchRef: strings.Repeat("x", 513), UpdatedAt: now},
		{TaskID: "t-1", Phase: "red", Next: []string{strings.Repeat("x", 2001)}, UpdatedAt: now},
		{TaskID: "t-1", Phase: "red", Done: make([]string, 101), Next: []string{"n"}, UpdatedAt: now},
	}
	for i, cp := range bads {
		for j := range cp.Done {
			cp.Done[j] = "d"
		}
		if err := cp.Validate(); err == nil {
			t.Fatalf("bad %d accepted: %+v", i, cp)
		}
	}
	ok := Checkpoint{TaskID: "t-1", Phase: "red", Next: []string{strings.Repeat("x", 2000)},
		PatchRef: strings.Repeat("x", 512), UpdatedAt: now}
	if err := ok.Validate(); err != nil {
		t.Fatal(err)
	}
	if _, err := ParseCheckpoint([]byte(`{"task_id":"t-1","phase":"done","attempt":0,"updated_at":"2027-01-02T08:00:00Z"} {"x":1}`)); err == nil {
		t.Fatal("trailing data accepted")
	}
	cp, err := ParseCheckpoint([]byte(`{"task_id":"t-1","phase":"done","attempt":0,"updated_at":"2027-01-02T08:00:00Z"}`))
	if err != nil || cp.Done == nil || cp.Blocked == nil || cp.Next == nil {
		t.Fatalf("null lists not normalized: %+v %v", cp, err)
	}
	ctx, err := cp.RebuildContext("book")
	if err != nil || !strings.Contains(ctx, "（无）") || strings.Contains(ctx, "patch 指针") {
		t.Fatalf("empty rebuild: %v\n%s", err, ctx)
	}
}

func TestDecideRelayBoundaries(t *testing.T) {
	cp := relayCP()
	cases := []struct {
		in   RelayInput
		want string
		next int
	}{
		{RelayInput{Attempt: 2, Signal: SignalTimeout, Checkpoint: cp}, "successor", 3},
		{RelayInput{Attempt: 1, Signal: SignalTimeout, Checkpoint: cp, RoundsWithoutHandle: 2}, "successor", 2},
		{RelayInput{Attempt: 1, Signal: SignalRunning, Checkpoint: cp, ElapsedMinutes: 330}, "prewarm", 2},
		{RelayInput{Attempt: 1, Signal: SignalRunning, Checkpoint: cp, ElapsedMinutes: 360}, "blocked_escalate", 0},
		{RelayInput{Attempt: 1, Signal: SignalRunning, Checkpoint: cp, ElapsedMinutes: 0}, "none", 0},
		{RelayInput{Attempt: 1, Signal: RelaySignal("bogus"), Checkpoint: cp}, "blocked_escalate", 0},
		{RelayInput{Attempt: 1, Signal: SignalQuota, Checkpoint: cp, AlternateAccount: true}, "switch_account_successor", 2},
	}
	for i, tc := range cases {
		d := DecideRelay(tc.in)
		if d.Action != tc.want || d.NextAttempt != tc.next {
			t.Fatalf("case %d: %+v want %s/%d", i, d, tc.want, tc.next)
		}
	}
	badCP := *cp
	badCP.Phase = "purple"
	if d := DecideRelay(RelayInput{Attempt: 1, Signal: SignalTimeout, Checkpoint: &badCP}); d.Action != "blocked_escalate" {
		t.Fatalf("invalid checkpoint: %+v", d)
	}
	d := DecideRelay(RelayInput{Attempt: 1, Signal: SignalRunning, Checkpoint: cp, ElapsedMinutes: 330})
	if !d.Prewarm || len(d.Keywords) != 1 || d.Keywords[0] != "relay_prewarm" {
		t.Fatalf("prewarm fields: %+v", d)
	}
}

func TestDecideWatchdogBoundaries(t *testing.T) {
	now := time.Unix(1799000000, 0).UTC()
	for _, tc := range []struct {
		in   WatchdogInput
		want string
	}{
		{WatchdogInput{Status: "queued", Now: now, LastCheckpointAt: now.Add(-time.Hour)}, "none"},
		{WatchdogInput{Status: "cancelled", Now: now, LastCheckpointAt: now.Add(-time.Hour)}, "none"},
		{WatchdogInput{Status: "in_progress", LastCheckpointAt: now.Add(-time.Hour)}, "unknown"},
		{WatchdogInput{Status: "in_progress", Now: now, LastCheckpointAt: now.Add(-31 * time.Minute)}, "cancel_then_relay"},
		{WatchdogInput{Status: "in_progress", Now: now, LastCheckpointAt: now.Add(-29 * time.Minute)}, "none"},
		{WatchdogInput{Status: "in_progress", Now: now, LastCheckpointAt: now.Add(-30*time.Minute - time.Second), Threshold: 30 * time.Minute}, "cancel_then_relay"},
		{WatchdogInput{Status: "in_progress", Now: now, LastCheckpointAt: now.Add(-time.Minute), Threshold: 30 * time.Minute, BytesGrowing: true}, "none"},
	} {
		if d := DecideWatchdog(tc.in); d.Action != tc.want {
			t.Fatalf("%+v -> %+v want %s", tc.in, d, tc.want)
		}
	}
}

func TestParallelLimitBoundaries(t *testing.T) {
	if r := ParallelLimit(14000, 1000, 3, 2.0); r.Limit != 14 || r.SafetyFactor != 1 {
		t.Fatalf("safety clamp: %+v", r)
	}
	if r := ParallelLimit(10000, 1000, 3, 1.0); r.Limit != 10 || r.State != "ok" {
		t.Fatalf("exact: %+v", r)
	}
	if r := ParallelLimit(32000, 1000, 3, 1.0); r.Limit != 32 {
		t.Fatalf("cap boundary: %+v", r)
	}
	if r := ParallelLimit(-1, 1000, 3, 0.7); r.State != "UNKNOWN" {
		t.Fatalf("negative avail: %+v", r)
	}
	if r := ParallelLimit(14000, -1, 3, 0.7); r.State != "UNKNOWN" {
		t.Fatalf("negative peak: %+v", r)
	}
}

// 样本累积: 第 3 次 envelope 样本后上限由 UNKNOWN 转 ok=9。
func TestRunnerSamplesAccumulateToLimit(t *testing.T) {
	dispatchTaskID.Store("relay-1")
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case r.Method == http.MethodPut:
			w.WriteHeader(201)
			fmt.Fprint(w, `{"commit":{"sha":"abc123head"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"workflow_runs":[{"id":4242,"status":"completed","conclusion":"success","head_sha":"abc123head","html_url":"https://example/run/4242"}]}`)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"artifacts":[{"id":7,"name":"session-relay-1","archive_download_url":"http://`+r.Host+`/dl/7"}]}`)
		case p == "/dl/7":
			writeEnvelopeZip(w, `{"task_id":"relay-1","verdict":"done","runner_mem_total_mb":16000,"runner_mem_avail_mb":14000,"runner_cpu_cores":4,"session_rss_peak_mb":1000}`)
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
	for i, wantState := range []string{"UNKNOWN", "UNKNOWN", "ok"} {
		res, err := d.Dispatch(context.Background(), "relay-1", "book")
		if err != nil || res.ParallelLimit == nil || res.ParallelLimit.State != wantState {
			t.Fatalf("dispatch %d: %+v err=%v", i, res.ParallelLimit, err)
		}
		if wantState == "ok" && res.ParallelLimit.Limit != 9 {
			t.Fatalf("limit=%d want 9", res.ParallelLimit.Limit)
		}
	}
	list, _ := store.List()
	if list[0].RunnerSamples != 3 || list[0].LastParallelLimit == nil || *list[0].LastParallelLimit != 9 {
		t.Fatalf("projection: %+v", list[0])
	}
}

// envelope 缺失: 无 checkpoint 决策 blocked_escalate 并落账号投影;
// 有 checkpoint 决策 successor。
func TestEnvelopeMissingRelayDecision(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case r.Method == http.MethodPut:
			w.WriteHeader(201)
			fmt.Fprint(w, `{"commit":{"sha":"abc123head"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"workflow_runs":[{"id":4242,"status":"completed","conclusion":"success","head_sha":"abc123head","html_url":"https://example/run/4242"}]}`)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"artifacts":[]}`)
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
	res, err := d.Dispatch(context.Background(), "relay-1", "book")
	if err != nil || res.Verdict != "unverified" || res.Relay == nil || res.Relay.Action != "blocked_escalate" {
		t.Fatalf("no checkpoint: %+v err=%v", res, err)
	}
	list, _ := store.List()
	if list[0].LastRelayAction != "blocked_escalate" {
		t.Fatalf("relay projection: %+v", list[0])
	}
	d.Checkpoint, d.Attempt = relayCP(), 1
	res, err = d.Dispatch(context.Background(), "relay-1", "book")
	if err != nil || res.Relay == nil || res.Relay.Action != "successor" || res.Relay.NextAttempt != 2 {
		t.Fatalf("with checkpoint: %+v err=%v", res, err)
	}
}

func writeEnvelopeZip(w http.ResponseWriter, envelope string) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	fw, _ := zw.Create("envelope.json")
	fmt.Fprint(fw, envelope)
	_ = zw.Close()
	_, _ = w.Write(buf.Bytes())
}
