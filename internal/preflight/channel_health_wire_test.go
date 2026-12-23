package preflight

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/channelhealth"
	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/router"
)

type wireUpstream struct {
	mu    sync.Mutex
	modes map[string]string
}

func (u *wireUpstream) set(channel, mode string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.modes[channel] = mode
}

func (u *wireUpstream) mode(channel string) string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.modes[channel]
}

func (u *wireUpstream) handle(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")
	if len(parts) != 3 || parts[1] != "chat" || parts[2] != "completions" {
		http.NotFound(w, r)
		return
	}
	channel := parts[0]
	body, _ := io.ReadAll(r.Body)
	var req map[string]any
	_ = json.Unmarshal(body, &req)
	tools, _ := req["tools"].([]any)
	isTool := len(tools) > 0
	mode := u.mode(channel)
	w.Header().Set("Content-Type", "application/json")
	switch mode {
	case "ok":
		if isTool {
			_, _ = io.WriteString(w, `{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"bridge_health_probe","arguments":"{\"ping\":\"ok\"}"}}]}}]}`)
		} else {
			_, _ = io.WriteString(w, `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"OK"}}]}`)
		}
	case "rate":
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"error":{"code":"RATE_LIMITED","message":"wire test"}}`)
	case "auth":
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":{"code":"API_KEY_DISABLED","message":"wire test"}}`)
	case "tool_rate":
		if isTool {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"error":{"code":"RATE_LIMITED","message":"wire test tool"}}`)
		} else {
			_, _ = io.WriteString(w, `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"OK"}}]}`)
		}
	default:
		http.Error(w, "bad mode", http.StatusInternalServerError)
	}
}

func writeChannelHealthFixture(t *testing.T, dir, upstreamURL string) (cfgPath, statePath string, cfg *channelhealth.Config) {
	t.Helper()
	const keyRef = "$WIRE_TEST_KEY"
	t.Setenv("WIRE_TEST_KEY", "wire-test-secret")
	cfgPath = filepath.Join(dir, "channel-health.json")
	statePath = filepath.Join(dir, "channel-health-state.json")
	raw, err := json.Marshal(map[string]any{
		"lane_id":          "channel-health-wire-test",
		"freshness_s":      300,
		"short_cooldown_s": 30,
		"max_cooldown_s":   240,
		"probe_timeout_s":  2,
		"state_path":       statePath,
		"inbox_root":       filepath.Join(dir, "inbox"),
		"channels": []map[string]any{
			{"id": "subq", "provider": "subq", "base_url": upstreamURL + "/subq", "model": "wire-subq", "api_key_ref": keyRef},
			{"id": "hy", "provider": "hy", "base_url": upstreamURL + "/hy", "model": "wire-hy", "api_key_ref": keyRef},
		},
		"chains": map[string]any{"p0": []string{"subq", "hy"}, "normal": []string{"subq", "hy"}, "volume": []string{"subq", "hy"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, _, err := channelhealth.LoadConfig(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	return cfgPath, statePath, loaded
}

func probeWireChannels(t *testing.T, cfg *channelhealth.Config, statePath string) channelhealth.ProbeReport {
	t.Helper()
	rep, err := channelhealth.ProbeAll(cfg, statePath, channelhealth.ProbeOptions{
		Lookup:    os.LookupEnv,
		Timeout:   time.Second,
		InboxRoot: filepath.Join(filepath.Dir(statePath), "inbox"),
		LaneID:    cfg.LaneID,
	})
	if err != nil {
		t.Fatalf("ProbeAll: %v", err)
	}
	return rep
}

func wireProbeResult(t *testing.T, rep channelhealth.ProbeReport, channel string) channelhealth.ProbeChannelResult {
	t.Helper()
	for _, r := range rep.Results {
		if r.Channel == channel {
			return r
		}
	}
	t.Fatalf("probe report missing channel %s: %+v", channel, rep.Results)
	return channelhealth.ProbeChannelResult{}
}

func expireChannelCooldown(t *testing.T, statePath, channel string) {
	t.Helper()
	st, err := channelhealth.LoadState(statePath)
	if err != nil {
		t.Fatal(err)
	}
	cst := st.Channels[channel]
	if cst == nil {
		t.Fatalf("state missing channel %s", channel)
	}
	cst.CooldownUntilMS = time.Now().UTC().UnixMilli() - 1
	if err := channelhealth.SaveState(statePath, st); err != nil {
		t.Fatal(err)
	}
}

// TestChooseChannelHealthWireDualProbeClassificationAndHalfOpen is the
// end-to-end fail-first test for wiring probe results into dispatch choices:
//   - chat+tool dual probe is the only recovery path;
//   - transient failures tolerate one probe, permanent failures open at once;
//   - dispatch rejects with the channel-health classification/error class;
//   - half-open recovery requires chat+tool both 200 and a tool-only failure
//     keeps the breaker open.
func TestChooseChannelHealthWireDualProbeClassificationAndHalfOpen(t *testing.T) {
	dir := t.TempDir()
	up := &wireUpstream{modes: map[string]string{"subq": "ok", "hy": "ok"}}
	modelSrv := httptest.NewServer(http.HandlerFunc(up.handle))
	t.Cleanup(modelSrv.Close)
	relay := healthServer(t, client.Health{OK: true, Name: "relay", Session: true, Active: 0, MaxJobs: 4, Sessions: 0, MaxSessions: 4})
	cfgPath, statePath, cfg := writeChannelHealthFixture(t, dir, modelSrv.URL)

	backendsPath := filepath.Join(dir, "backends.json")
	raw, err := json.Marshal(map[string]any{
		"backends": []map[string]any{
			{"name": "subq", "url": relay.URL, "channel_id": "subq", "priority": 90, "session": true, "exec": true},
			{"name": "hy", "url": relay.URL, "channel_id": "hy", "priority": 50, "session": true, "exec": true},
		},
		"health_ttl_s": 30, "health_debounce": 1, "health_debounce_interval_ms": 1,
		"channel_health": map[string]any{"enabled": true, "config_path": cfgPath, "state_path": statePath},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(backendsPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	rt, err := router.Load(backendsPath)
	if err != nil {
		t.Fatal(err)
	}
	mgr := testManager(t, nil, "", "")
	opts := Options{NeedSession: true, Agent: "pi", EstMB: 200}

	// Initial dual probe: both channels chat+tool OK, enforce mode (no shadow).
	rep := probeWireChannels(t, cfg, statePath)
	subq := wireProbeResult(t, rep, "subq")
	if subq.Requests != 2 || subq.State != channelhealth.CircuitClosed || subq.Classification != channelhealth.ClassOK {
		t.Fatalf("initial dual probe must issue chat+tool and close: %+v", subq)
	}
	plan, err := Choose(context.Background(), rt, mgr, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !plan.OK() || plan.Target.Backend.Name != "subq" {
		t.Fatalf("healthy subq must be selected: target=%+v rejected=%s", plan.Target, plan.RejectedTextWithCodes())
	}

	// One transient 429 is tolerated by dispatch (threshold 2).
	up.set("subq", "rate")
	rep = probeWireChannels(t, cfg, statePath)
	subq = wireProbeResult(t, rep, "subq")
	if subq.State != channelhealth.CircuitClosed || subq.Classification != channelhealth.ClassRateLimited || subq.ConsecutiveFailures != 1 {
		t.Fatalf("first transient 429 must stay closed with failures=1: %+v", subq)
	}
	plan, err = Choose(context.Background(), rt, mgr, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !plan.OK() || plan.Target.Backend.Name != "subq" {
		t.Fatalf("single transient failure must not remove subq: target=%+v rejected=%s", plan.Target, plan.RejectedTextWithCodes())
	}

	// Second transient 429 opens the breaker; dispatch must reject with the
	// channel-health classification and transient error class.
	rep = probeWireChannels(t, cfg, statePath)
	subq = wireProbeResult(t, rep, "subq")
	if subq.State != channelhealth.CircuitOpen || subq.ConsecutiveFailures != 2 || subq.ErrorClass != channelhealth.ErrorClassTransient {
		t.Fatalf("second transient 429 must open as transient: %+v", subq)
	}
	plan, err = Choose(context.Background(), rt, mgr, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !plan.OK() || plan.Target.Backend.Name != "hy" {
		t.Fatalf("open subq must fall back to hy: target=%+v rejected=%s", plan.Target, plan.RejectedTextWithCodes())
	}
	rej := plan.Rejected["subq"]
	if !strings.Contains(rej, "channel-health:") || !strings.Contains(rej, "rate_limited") || !strings.Contains(rej, "transient") {
		t.Fatalf("dispatch rejection must carry channel-health classification/error_class, got %q", rej)
	}

	// Half-open recovery: cooldown elapsed + chat+tool dual 200 closes subq and
	// dispatch returns to it in priority order.
	expireChannelCooldown(t, statePath, "subq")
	up.set("subq", "ok")
	rep = probeWireChannels(t, cfg, statePath)
	subq = wireProbeResult(t, rep, "subq")
	if subq.Requests != 2 || subq.State != channelhealth.CircuitClosed || !subq.ObservedPass {
		t.Fatalf("half-open recovery requires chat+tool dual 200: %+v", subq)
	}
	plan, err = Choose(context.Background(), rt, mgr, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !plan.OK() || plan.Target.Backend.Name != "subq" {
		t.Fatalf("recovered subq must be selected again: target=%+v rejected=%s", plan.Target, plan.RejectedTextWithCodes())
	}

	// Permanent auth failure opens on one confirmation and rejects as permanent.
	up.set("subq", "auth")
	rep = probeWireChannels(t, cfg, statePath)
	subq = wireProbeResult(t, rep, "subq")
	if subq.State != channelhealth.CircuitOpen || subq.Classification != channelhealth.ClassAuthDisabled || subq.ConsecutiveFailures != 1 || subq.ErrorClass != channelhealth.ErrorClassPermanent {
		t.Fatalf("401 must open on first confirmation as permanent: %+v", subq)
	}
	plan, err = Choose(context.Background(), rt, mgr, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !plan.OK() || plan.Target.Backend.Name != "hy" {
		t.Fatalf("auth-open subq must fall back to hy: target=%+v rejected=%s", plan.Target, plan.RejectedTextWithCodes())
	}
	rej = plan.Rejected["subq"]
	if !strings.Contains(rej, "channel-health:") || !strings.Contains(rej, "auth_disabled") || !strings.Contains(rej, "permanent") {
		t.Fatalf("permanent rejection must carry classification/error_class, got %q", rej)
	}

	// Half-open tool-only failure: chat returns 200 but tool returns 429, so
	// recovery must not happen (dual probe required) and dispatch stays on hy.
	expireChannelCooldown(t, statePath, "subq")
	up.set("subq", "tool_rate")
	rep = probeWireChannels(t, cfg, statePath)
	subq = wireProbeResult(t, rep, "subq")
	if subq.Requests != 2 || subq.Stage != "tool" || subq.State != channelhealth.CircuitOpen {
		t.Fatalf("half-open tool failure must issue both probes and stay open: %+v", subq)
	}
	plan, err = Choose(context.Background(), rt, mgr, opts)
	if err != nil {
		t.Fatal(err)
	}
	if !plan.OK() || plan.Target.Backend.Name != "hy" {
		t.Fatalf("tool-failed subq must not recover: target=%+v rejected=%s", plan.Target, plan.RejectedTextWithCodes())
	}
}
