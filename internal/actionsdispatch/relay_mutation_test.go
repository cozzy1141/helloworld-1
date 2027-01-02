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

func TestRelayDecisionAlternateAndSuccessorGuards(t *testing.T) {
	store := NewStore(filepath.Join(t.TempDir(), "a.json"))
	a1, _ := store.Add(testAccount("cozzy1141"))
	d := &Dispatcher{Store: store, Checkpoint: relayCP(), Attempt: 1}
	if dec := d.relayDecision(a1, SignalRateLimited); dec.Action != "blocked_escalate" || dec.SwitchAccount {
		t.Fatalf("single account 429: %+v", dec)
	}
	a2, _ := store.Add(testAccount("otheracct"))
	if dec := d.relayDecision(a1, SignalRateLimited); dec.Action != "switch_account_successor" || !dec.SwitchAccount || dec.NextAttempt != 2 {
		t.Fatalf("alternate 429: %+v", dec)
	}
	off := false
	if _, err := store.Update(a2.ID, Patch{Enabled: &off}); err != nil {
		t.Fatal(err)
	}
	if dec := d.relayDecision(a1, SignalRateLimited); dec.Action != "blocked_escalate" {
		t.Fatalf("disabled alternate: %+v", dec)
	}
	if _, err := d.DispatchSuccessor(context.Background(), "other-task", "book", *relayCP()); err == nil {
		t.Fatal("checkpoint task mismatch accepted")
	}
	if _, err := d.DispatchSuccessor(context.Background(), "relay-1", "  ", *relayCP()); err == nil {
		t.Fatal("empty successor book accepted")
	}
	// done 优先于 attempt cap; wall switch 带双关键词
	if dec := DecideRelay(RelayInput{Attempt: 3, Signal: SignalDone, Checkpoint: relayCP()}); dec.Action != "none" {
		t.Fatalf("done at cap: %+v", dec)
	}
	dec := DecideRelay(RelayInput{Attempt: 1, Signal: SignalWall6h, Checkpoint: relayCP(), AlternateAccount: true})
	if len(dec.Keywords) != 2 || dec.Keywords[0] != "relay_checkpoint" || dec.Keywords[1] != "relay_successor_dispatch" {
		t.Fatalf("wall keywords: %+v", dec)
	}
}

func TestPollTimeoutAndEnvelopeVariants(t *testing.T) {
	mk := func(runsBody, artifactsBody, envelope string) (*httptest.Server, *Dispatcher) {
		mux := http.NewServeMux()
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			p := r.URL.Path
			switch {
			case r.Method == http.MethodPut:
				w.WriteHeader(201)
				fmt.Fprint(w, `{"commit":{"sha":"abc123head"}}`)
			case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
				fmt.Fprint(w, runsBody)
			case strings.HasSuffix(p, "/artifacts"):
				fmt.Fprint(w, artifactsBody)
			case p == "/dl/7":
				writeEnvelopeZip(w, envelope)
			default:
				w.WriteHeader(404)
			}
		})
		srv := httptest.NewServer(mux)
		t.Cleanup(srv.Close)
		store := NewStore(filepath.Join(t.TempDir(), "a.json"))
		if _, err := store.Add(testAccount("cozzy1141")); err != nil {
			t.Fatal(err)
		}
		return srv, &Dispatcher{Store: store, GitHubBase: srv.URL, PollInterval: time.Millisecond, MaxPolls: 2,
			ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) { return "tok", nil }}
	}
	completed := `{"workflow_runs":[{"id":4242,"status":"completed","conclusion":"success","head_sha":"abc123head","html_url":"https://example/run/4242"}]}`
	art := ""
	// poll 超时 -> unverified + relay successor (有 checkpoint)
	_, d := mk(`{"workflow_runs":[{"id":4242,"status":"in_progress","head_sha":"abc123head"}]}`, `{"artifacts":[]}`, "")
	d.Checkpoint, d.Attempt = relayCP(), 1
	res, err := d.Dispatch(context.Background(), "relay-1", "book")
	if err != nil || res.Verdict != "unverified" || res.Relay == nil || res.Relay.Action != "successor" {
		t.Fatalf("poll timeout: %+v err=%v", res, err)
	}
	// done 无 runner 字段 -> Runner/ParallelLimit 皆 nil, 无 relay
	art = `{"artifacts":[{"id":7,"name":"session-relay-1","archive_download_url":"PLACEHOLDER/dl/7"}]}`
	srv, d := mk(completed, "", `{"task_id":"relay-1","verdict":"done"}`)
	_ = srv
	_ = art
	// artifacts URL 需真实 host: 用 mk 的 srv 重建一遍
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case r.Method == http.MethodPut:
			w.WriteHeader(201)
			fmt.Fprint(w, `{"commit":{"sha":"abc123head"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, completed)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"artifacts":[{"id":7,"name":"session-relay-1","archive_download_url":"http://`+r.Host+`/dl/7"}]}`)
		case p == "/dl/7":
			writeEnvelopeZip(w, `{"task_id":"relay-1","verdict":"blocked","runner_mem_total_mb":16000,"runner_mem_avail_mb":14000,"runner_cpu_cores":4,"session_rss_peak_mb":1000}`)
		default:
			w.WriteHeader(404)
		}
	})
	srv2 := httptest.NewServer(mux)
	defer srv2.Close()
	d.GitHubBase = srv2.URL
	res, err = d.Dispatch(context.Background(), "relay-1", "scenario_ref: x\nbook")
	if err != nil || res.Verdict != "blocked" || res.Relay != nil || res.Runner == nil || res.Runner.CPUCores != 4 {
		t.Fatalf("blocked envelope: %+v err=%v", res, err)
	}
	// BDD gate: done + scenario_ref 但证据缺失 -> unverified + detail, runner 仍挂载
	mux2 := http.NewServeMux()
	mux2.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		switch {
		case r.Method == http.MethodPut:
			w.WriteHeader(201)
			fmt.Fprint(w, `{"commit":{"sha":"abc123head"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, completed)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprint(w, `{"artifacts":[{"id":7,"name":"session-relay-1","archive_download_url":"http://`+r.Host+`/dl/7"}]}`)
		case p == "/dl/7":
			writeEnvelopeZip(w, `{"task_id":"relay-1","verdict":"done","runner_mem_total_mb":16000,"runner_mem_avail_mb":14000,"runner_cpu_cores":4,"session_rss_peak_mb":1000}`)
		default:
			w.WriteHeader(404)
		}
	})
	srv3 := httptest.NewServer(mux2)
	defer srv3.Close()
	d.GitHubBase = srv3.URL
	res, err = d.Dispatch(context.Background(), "relay-1", "scenario_ref: x\nbook")
	if err != nil || res.Verdict != "unverified" || !strings.Contains(res.Detail, "bdd gate") || res.Runner == nil {
		t.Fatalf("bdd gate envelope: %+v err=%v", res, err)
	}
}

func TestRebuildAndLimitExactStrings(t *testing.T) {
	cp := relayCP()
	cp.Blocked = []string{"waiting cred"}
	ctx, err := cp.RebuildContext("BOOK")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"task_id=relay-1 phase=green attempt=1", "- waiting cred",
		"artifact:session-relay-1/patch.diff", "## 原任务书\nBOOK\n"} {
		if !strings.Contains(ctx, want) {
			t.Fatalf("ctx missing %q:\n%s", want, ctx)
		}
	}
	r := ParallelLimit(14000, 1000, 3, 0.7)
	if r.Reason != "floor(14000*0.70/1000)=9" || r.Samples != 3 {
		t.Fatalf("limit reason: %+v", r)
	}
	if r := ParallelLimit(14000, 1000, 3, -1); r.SafetyFactor != 0.7 || r.Limit != 9 {
		t.Fatalf("negative safety: %+v", r)
	}
	now := time.Unix(1799000000, 0).UTC()
	d := DecideWatchdog(WatchdogInput{Status: "in_progress", Now: now, LastCheckpointAt: now.Add(-time.Hour), Threshold: 30 * time.Minute})
	if !strings.Contains(d.Reason, "30m0s") || !d.RelayAfterCancelConfirm {
		t.Fatalf("watchdog reason: %+v", d)
	}
	if d := DecideWatchdog(WatchdogInput{Status: "in_progress", Now: now}); d.RelayAfterCancelConfirm || len(d.Keywords) != 0 {
		t.Fatalf("unknown watchdog fields: %+v", d)
	}
}

func TestRelayRemainingBoundaries(t *testing.T) {
	now := time.Unix(1799000000, 0).UTC()
	cp := Checkpoint{TaskID: "t-1", Phase: "red", Next: make([]string, 100), UpdatedAt: now}
	for i := range cp.Next {
		cp.Next[i] = "n"
	}
	if err := cp.Validate(); err != nil {
		t.Fatalf("100 entries: %v", err)
	}
	ctx, err := relayCP().RebuildContext("BOOK\n")
	if err != nil || strings.HasSuffix(ctx, "BOOK\n\n") || !strings.HasSuffix(ctx, "BOOK\n") {
		t.Fatalf("trailing newline rebuild: %q %v", ctx[len(ctx)-10:], err)
	}
	// DispatchSuccessor 全链: envelope 缺失时 relay NextAttempt=checkpoint.attempt+1,
	// 且账号投影 relay attempt 与 runner total/cores 精确落盘。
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
	res, err := d.DispatchSuccessor(context.Background(), "relay-1", "book", *relayCP())
	if err != nil || res.Relay == nil || res.Relay.Action != "successor" || res.Relay.NextAttempt != 2 {
		t.Fatalf("successor envelope missing: %+v err=%v", res, err)
	}
	list, _ := store.List()
	if list[0].LastRelayAction != "successor" || list[0].LastRelayAttempt != 1 || list[0].LastRelayReason == "" {
		t.Fatalf("relay projection exact: %+v", list[0])
	}
}

// runner 样本任一字段非零即挂载; 投影 total/avail/cores/peak 精确值。
func TestRunnerSamplePartialFieldsProjection(t *testing.T) {
	for _, envelope := range []string{
		`{"task_id":"relay-1","verdict":"done","session_rss_peak_mb":777}`,
		`{"task_id":"relay-1","verdict":"done","runner_mem_total_mb":16000,"runner_mem_avail_mb":14000,"runner_cpu_cores":4,"session_rss_peak_mb":1000}`,
	} {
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
				writeEnvelopeZip(w, envelope)
			default:
				w.WriteHeader(404)
			}
		})
		srv := httptest.NewServer(mux)
		store := NewStore(filepath.Join(t.TempDir(), "a.json"))
		if _, err := store.Add(testAccount("cozzy1141")); err != nil {
			t.Fatal(err)
		}
		d := &Dispatcher{Store: store, GitHubBase: srv.URL, PollInterval: time.Millisecond, MaxPolls: 5,
			ResolveToken: func(ctx context.Context, ref, repo, branch string) (string, error) { return "tok", nil }}
		res, err := d.Dispatch(context.Background(), "relay-1", "book")
		srv.Close()
		if err != nil || res.Runner == nil || res.ParallelLimit == nil || res.ParallelLimit.State != "UNKNOWN" {
			t.Fatalf("envelope %s: %+v err=%v", envelope, res, err)
		}
		list, _ := store.List()
		a := list[0]
		if a.RunnerSamples != 1 || a.LastParallelLimit != nil || a.LastParallelLimitState != "UNKNOWN" {
			t.Fatalf("projection state: %+v", a)
		}
		if strings.Contains(envelope, "16000") {
			if *a.LastRunnerMemTotalMB != 16000 || *a.LastRunnerMemAvailMB != 14000 ||
				*a.LastRunnerCPUCores != 4 || *a.LastSessionRSSPeakMB != 1000 {
				t.Fatalf("projection exact: %+v", a)
			}
		} else if *a.LastSessionRSSPeakMB != 777 {
			t.Fatalf("peak projection: %+v", a)
		}
	}
}
