package channelhealth

// Fail-first acceptance for PLAN §2.2 channel-health true consumption
// (2026-12-24): 401/402 isolate after 1, 429/503 transfer after 2,
// half-open recovery needs chat+tool double-200, wanai -1214 full name is
// not forbidden, UNKNOWN never kills, decision log lands a true row.

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// scriptedUpstream returns the given HTTP statuses in request order; a 200
// answers chat or tool shape depending on the request body.
func scriptedUpstream(t *testing.T, statuses ...int) (*httptest.Server, *int32) {
	t.Helper()
	var hits int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := int(atomic.AddInt32(&hits, 1)) - 1
		status := http.StatusOK
		if n < len(statuses) {
			status = statuses[n]
		} else if len(statuses) > 0 {
			status = statuses[len(statuses)-1]
		}
		body := make([]byte, 4096)
		m, _ := r.Body.Read(body)
		isTool := strings.Contains(string(body[:m]), `"tools"`)
		w.Header().Set("Content-Type", "application/json")
		if status != http.StatusOK {
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":{"code":"SCRIPTED"}}`))
			return
		}
		if isTool {
			_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"bridge_health_probe","arguments":"{\"ping\":\"ok\"}"}}]}}]}`))
		} else {
			_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"OK"}}]}`))
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &hits
}

func singleChannelConfig(baseURL string) *Config {
	cfg := testConfig(baseURL)
	cfg.Channels = cfg.Channels[1:2] // subq only
	cfg.Chains = map[string][]string{
		string(TaskP0): {"subq"}, string(TaskNormal): {"subq"}, string(TaskVolume): {"subq"},
	}
	return cfg
}

func probeOnce(t *testing.T, cfg *Config, statePath string, now time.Time) ProbeChannelResult {
	t.Helper()
	rep, err := ProbeAll(cfg, statePath, ProbeOptions{
		Now:    func() time.Time { return now },
		Lookup: testLookup("accept-secret"),
	})
	if err != nil {
		t.Fatalf("ProbeAll: %v", err)
	}
	if len(rep.Results) != 1 {
		t.Fatalf("results=%+v", rep.Results)
	}
	return rep.Results[0]
}

func TestAccept401And402IsolateAfterOne(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusPaymentRequired} {
		srv, _ := scriptedUpstream(t, status)
		cfg := singleChannelConfig(srv.URL)
		now := time.Now().UTC()
		res := probeOnce(t, cfg, filepath.Join(t.TempDir(), "state.json"), now)
		if res.State != CircuitOpen || res.Classification != ClassAuthDisabled || res.ConsecutiveFailures != 1 {
			t.Fatalf("status %d: got %+v, want open/auth_disabled after 1", status, res)
		}
	}
}

func TestAccept429And503TransferAfterTwo(t *testing.T) {
	for _, status := range []int{http.StatusTooManyRequests, http.StatusServiceUnavailable} {
		srv, _ := scriptedUpstream(t, status, status)
		cfg := singleChannelConfig(srv.URL)
		statePath := filepath.Join(t.TempDir(), "state.json")
		now := time.Now().UTC()
		first := probeOnce(t, cfg, statePath, now)
		if first.State != CircuitClosed || first.ConsecutiveFailures != 1 {
			t.Fatalf("status %d first: got %+v, want closed/1 (no transfer yet)", status, first)
		}
		second := probeOnce(t, cfg, statePath, now.Add(time.Second))
		if second.State != CircuitOpen || second.ConsecutiveFailures != 2 {
			t.Fatalf("status %d second: got %+v, want open/2 (transfer)", status, second)
		}
	}
}

func TestAcceptHalfOpenDouble200RecoversSingle200DoesNot(t *testing.T) {
	now := time.Now().UTC()
	seedHalfOpen := func(t *testing.T, cfg *Config, statePath string) {
		t.Helper()
		st := newState()
		st.Channels["subq"] = &ChannelState{
			ID: "subq", State: CircuitHalfOpen, Classification: ClassRateLimited,
			ConsecutiveFailures: 2, LastProbeAtMS: nowMS(now),
			ConfigHash: ChannelConfigHash(cfg.Channels[0], testLookup("accept-secret")),
		}
		if err := SaveState(statePath, st); err != nil {
			t.Fatal(err)
		}
	}
	// chat 200 + tool 200 -> closed.
	srv, hits := scriptedUpstream(t, 200, 200)
	cfg := singleChannelConfig(srv.URL)
	statePath := filepath.Join(t.TempDir(), "state.json")
	seedHalfOpen(t, cfg, statePath)
	res := probeOnce(t, cfg, statePath, now)
	if res.State != CircuitClosed || res.Classification != ClassOK || *hits != 2 {
		t.Fatalf("double-200 half-open: got %+v hits=%d, want closed/ok/2", res, *hits)
	}
	// chat 200 + tool 503 -> must not recover.
	srv2, _ := scriptedUpstream(t, 200, 503)
	cfg2 := singleChannelConfig(srv2.URL)
	statePath2 := filepath.Join(t.TempDir(), "state.json")
	seedHalfOpen(t, cfg2, statePath2)
	res2 := probeOnce(t, cfg2, statePath2, now)
	if res2.State == CircuitClosed {
		t.Fatalf("single-200 half-open recovered: %+v", res2)
	}
}

func TestAcceptWanai1214FullNameNotForbiddenGptloadIs(t *testing.T) {
	wanai := Channel{ID: "TEMP_MODEL", Provider: "wanai", Model: "deepseek-ai/DeepSeek-V4.1-Flash-1214"}
	if IsForbiddenChannel(wanai) {
		t.Fatalf("wanai full-name -1214 must not be forbidden: %+v", wanai)
	}
	if IsForbiddenModel("wanai/deepseek-ai/DeepSeek-V4.1-Flash-1214") {
		t.Fatal("wanai/deepseek-ai/DeepSeek-V4.1-Flash-1214 must not be forbidden")
	}
	gptload := Channel{ID: "DS", Provider: "gptload", Model: "deepseek-v4.1-flash-1214"}
	if !IsForbiddenChannel(gptload) {
		t.Fatal("gptload/deepseek-v4.1-flash-1214 must stay forbidden")
	}
	if !IsForbiddenModel("gptload/deepseek-v4.1-flash-1214") || !IsForbiddenModel(ForbiddenModel) {
		t.Fatal("gptload -1214 full name and bare -1214 must stay forbidden")
	}
}

func TestAcceptUnknownDoesNotKillGate(t *testing.T) {
	lookup := testLookup("accept-secret")
	cfg := testConfig("http://127.0.0.1:1")
	now := time.Now().UTC()
	ch := gateTestChannel(t, cfg, "subq")

	// No state entry at all (UNKNOWN) -> allow.
	if allow, reason := Gate(cfg, newState(), ch.ID, now, lookup); !allow {
		t.Fatalf("no_data must not kill: reason=%q", reason)
	}
	// Stale closed/ok (ticker died) -> allow, not kill-all.
	st := newState()
	st.Channels[ch.ID] = gateTestState(ch, CircuitClosed, ClassOK, now.Add(-2*time.Hour), lookup)
	if allow, reason := Gate(cfg, st, ch.ID, now, lookup); !allow {
		t.Fatalf("stale must not kill: reason=%q", reason)
	}
	// Unknown channel id -> allow (unmapped is UNKNOWN, not evidence).
	if allow, reason := Gate(cfg, newState(), "not-a-channel", now, lookup); !allow {
		t.Fatalf("unknown channel must not kill: reason=%q", reason)
	}
	// Positive evidence still kills: open breaker inside cooldown, even stale.
	st2 := newState()
	cst := gateTestState(ch, CircuitOpen, ClassAuthDisabled, now.Add(-2*time.Hour), lookup)
	cst.CooldownUntilMS = now.Add(time.Hour).UnixMilli()
	st2.Channels[ch.ID] = cst
	if allow, _ := Gate(cfg, st2, ch.ID, now, lookup); allow {
		t.Fatal("open auth breaker inside cooldown must deny even when stale")
	}
}

func TestAcceptDecisionLogTrueRow(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions.jsonl")
	rec := DecisionLogRecord{
		GeneratedAtMS:  time.Now().UTC().UnixMilli(),
		Channel:        "subq",
		Backend:        "subq-backend",
		Classification: string(ClassRateLimited),
		ErrorClass:     string(ErrorClassTransient),
		Action:         "deny",
		Reason:         "open:rate_limited",
		Mode:           "enforce",
	}
	if err := AppendDecisionLog(path, rec); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var got DecisionLogRecord
	if err := json.Unmarshal([]byte(strings.TrimSpace(string(raw))), &got); err != nil {
		t.Fatalf("decision log row not JSON: %v raw=%s", err, raw)
	}
	if got.Channel != "subq" || got.Classification != "rate_limited" || got.Action != "deny" || got.Reason == "" {
		t.Fatalf("decision log row missing channel/class/action/reason: %+v", got)
	}
}
