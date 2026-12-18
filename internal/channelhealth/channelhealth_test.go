package channelhealth

import (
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
)

type fakeUpstream struct {
	server *httptest.Server
	mu     sync.Mutex
	mode   string

	requestFailures []string
	seenBearerOK    bool
	seenToolRequest bool
	seenUA          string
	seenSession     string
	requests        int
	secret          string
}

func newFakeUpstream(t *testing.T, secret string) *fakeUpstream {
	t.Helper()
	f := &fakeUpstream{mode: "ok", secret: secret}
	f.server = httptest.NewServer(http.HandlerFunc(f.handle))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fakeUpstream) setMode(mode string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.mode = mode
}

func (f *fakeUpstream) resetObserved() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requestFailures = nil
	f.seenBearerOK = false
	f.seenToolRequest = false
	f.seenUA = ""
	f.seenSession = ""
	f.requests = 0
}

func (f *fakeUpstream) baseURL(mode string) string { return f.server.URL + "/" + mode }

func (f *fakeUpstream) fail(msg string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requestFailures = append(f.requestFailures, strings.TrimSpace(msg))
}

func (f *fakeUpstream) handle(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	mode := f.mode
	secret := f.secret
	f.requests++
	f.mu.Unlock()

	path := strings.TrimPrefix(r.URL.Path, "/")
	parts := strings.Split(path, "/")
	if len(parts) != 3 || parts[1] != "chat" || parts[2] != "completions" {
		http.Error(w, `{"error":{"code":"BAD_PATH"}}`, http.StatusNotFound)
		return
	}
	ua := r.Header.Get("User-Agent")
	session := r.Header.Get("x-opencode-session")
	f.mu.Lock()
	f.seenUA = ua
	f.seenSession = session
	if r.Header.Get("Authorization") == "Bearer "+secret {
		f.seenBearerOK = true
	} else {
		f.requestFailures = append(f.requestFailures, "missing bearer credential injection")
	}
	if ua != DefaultUserAgent {
		f.requestFailures = append(f.requestFailures, "unexpected user-agent "+ua)
	}
	if session != DefaultSessionID {
		f.requestFailures = append(f.requestFailures, "unexpected x-opencode-session")
	}
	f.mu.Unlock()

	body, _ := io.ReadAll(r.Body)
	var req map[string]any
	_ = json.Unmarshal(body, &req)
	if _, ok := req["model"].(string); !ok {
		f.fail("missing model")
	}
	tools, _ := req["tools"].([]any)
	isTool := len(tools) > 0
	if isTool {
		if _, ok := req["tool_choice"]; !ok {
			f.fail("tool probe missing tool_choice")
		}
		f.mu.Lock()
		f.seenToolRequest = true
		f.mu.Unlock()
	}

	w.Header().Set("Content-Type", "application/json")
	switch mode {
	case "ok":
		if isTool {
			io.WriteString(w, `{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"bridge_health_probe","arguments":"{\"ping\":\"ok\"}"}}]}}]}`)
		} else {
			io.WriteString(w, `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"OK"}}]}`)
		}
	case "auth":
		w.WriteHeader(http.StatusUnauthorized)
		// Echo the secret and a raw marker to prove response bodies are never
		// persisted or printed by the health layer.
		io.WriteString(w, `{"error":{"code":"API_KEY_DISABLED","message":"RAW_BODY_LEAK_MARKER `+secret+`"}}`)
	case "rate":
		w.WriteHeader(http.StatusTooManyRequests)
		io.WriteString(w, `{"error":{"code":"RATE_LIMITED","message":"RAW_BODY_LEAK_MARKER"}}`)
	case "down":
		w.WriteHeader(http.StatusServiceUnavailable)
		io.WriteString(w, `{"error":{"code":"UPSTREAM_UNAVAILABLE","message":"RAW_BODY_LEAK_MARKER"}}`)
	case "slow":
		time.Sleep(150 * time.Millisecond)
		io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"late"}}]}`)
	case "malformed_chat":
		io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":""}}]}`)
	case "malformed_tool":
		if isTool {
			io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"text only"}}]}`)
		} else {
			io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
		}
	default:
		f.fail("unknown mode " + mode)
		http.Error(w, `{"error":{"code":"UNKNOWN_MODE"}}`, http.StatusBadRequest)
	}
}

func testLookup(secret string) func(string) (string, bool) {
	env := map[string]string{
		"TEST_DS_KEY":         secret,
		"TEST_SUBQ_KEY":       secret,
		"TEST_TEMP_MODEL_KEY": secret,
	}
	return func(k string) (string, bool) {
		v, ok := env[k]
		return v, ok
	}
}

func testConfig(baseURL string) *Config {
	cfg := DefaultConfig()
	cfg.LaneID = "channel-health-test"
	cfg.FreshnessS = 300
	cfg.ShortCooldownS = 30
	cfg.MaxCooldownS = 240
	cfg.ProbeTimeoutS = 5
	for i := range cfg.Channels {
		ch := &cfg.Channels[i]
		ch.BaseURL = baseURL
		ch.Model = "health-model-" + strings.ToLower(ch.ID)
		switch ch.ID {
		case "DS":
			ch.APIKeyRef = "$TEST_DS_KEY"
			ch.Paid = true
		case "subq":
			ch.APIKeyRef = "$TEST_SUBQ_KEY"
			ch.Paid = false
		case "TEMP_MODEL":
			ch.APIKeyRef = "$TEST_TEMP_MODEL_KEY"
			ch.Paid = false
		}
	}
	return &cfg
}

func readAllFiles(t *testing.T, root string) string {
	t.Helper()
	var b strings.Builder
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		b.Write(raw)
		b.WriteByte('\n')
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return b.String()
}

func TestForbiddenModelRejectedInConfigAndNeverSelected(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "cfg.json")
	raw := `{
		"channels": [
			{"id":"DS","provider":"gptload","base_url":"http://127.0.0.1:1/v1","model":"gptload/deepseek-v4.1-flash-1214","api_key_ref":"$TEST_DS_KEY","paid":true}
		],
		"chains": {"p0":["DS"],"normal":["DS"],"volume":["DS"]}
	}`
	if err := os.WriteFile(cfgPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	_, warnings, err := LoadConfig(cfgPath)
	if err == nil || !strings.Contains(err.Error(), ForbiddenModel) || !strings.Contains(err.Error(), "FORBIDDEN") {
		t.Fatalf("expected forbidden model config error, got err=%v warnings=%v", err, warnings)
	}
	if len(warnings) == 0 || !strings.Contains(strings.Join(warnings, "\n"), ForbiddenModel) {
		t.Fatalf("expected forbidden model warning, got %v", warnings)
	}

	// Manually injected forbidden model (bypassing LoadConfig validation) must
	// still be refused by Decide.
	cfg := testConfig("http://127.0.0.1:1")
	cfg.Channels[0].Model = "gptload/" + ForbiddenModel
	cfg.Chains[string(TaskP0)] = []string{"DS"}
	st := newStateForConfig(cfg, t, time.Now().UTC(), testLookup("secret-forbidden-test"))
	dec := Decide(cfg, st, TaskP0, time.Now().UTC(), testLookup("secret-forbidden-test"))
	if dec.Action != "no_dispatch" || dec.Channel != "" {
		t.Fatalf("forbidden 1214 selected: %+v", dec)
	}
	if !dec.Alert || !strings.Contains(strings.Join(dec.Rejected, ","), "forbidden_model") {
		t.Fatalf("forbidden rejection must alert and record rejected reason: %+v", dec)
	}
	if dec.ChannelModel != "" {
		t.Fatalf("forbidden model leaked into decision channel_model: %q", dec.ChannelModel)
	}
	// Even if a second healthy channel follows the forbidden one, it is
	// selected only with an alert for the rejected forbidden entry.
	cfg2 := testConfig("http://127.0.0.1:1")
	cfg2.Channels[0].Model = "gptload/" + ForbiddenModel
	dec2 := Decide(cfg2, st, TaskP0, time.Now().UTC(), testLookup("secret-forbidden-test"))
	if dec2.Action != "dispatch" || dec2.Channel == "DS" || !dec2.Alert {
		t.Fatalf("expected degradation around forbidden entry with alert, got %+v", dec2)
	}

	// Chain entries themselves also reject the forbidden token.
	cfg3 := testConfig("http://127.0.0.1:1")
	cfg3.Chains[string(TaskP0)] = []string{ForbiddenModel, "subq"}
	dec3 := Decide(cfg3, st, TaskP0, time.Now().UTC(), testLookup("secret-forbidden-test"))
	if dec3.Action != "dispatch" || dec3.Channel != "subq" || !dec3.Alert ||
		!strings.Contains(strings.Join(dec3.Rejected, ","), "forbidden_model") {
		t.Fatalf("forbidden chain entry not rejected with alert: %+v", dec3)
	}
}

func TestAuthCooldownMinimumSixHours(t *testing.T) {
	cfg := testConfig("http://127.0.0.1:1")
	cfg.AuthCooldownS = 3600
	if _, err := validateAndNormalize(cfg); err == nil {
		t.Fatalf("expected auth_cooldown_s below 6h to be rejected")
	}
}

func TestProbeClassificationsCooldownAndNoSecretLeak(t *testing.T) {
	const secret = "TOP_SECRET_CHANNEL_HEALTH_VALUE"
	up := newFakeUpstream(t, secret)
	baseNow := time.Date(2026, 12, 19, 0, 30, 0, 0, time.UTC)

	cases := []struct {
		mode      string
		wantClass Classification
		wantCode  string
		wantReqs  int
		wantStage string
		cooldown  time.Duration
	}{
		{"ok", ClassOK, "", 2, "tool", 0},
		{"auth", ClassAuthDisabled, "API_KEY_DISABLED", 1, "chat", DefaultAuthCooldown},
		{"rate", ClassRateLimited, "RATE_LIMITED", 1, "chat", 30 * time.Second},
		{"down", ClassUpstreamDown, "UPSTREAM_UNAVAILABLE", 1, "chat", 30 * time.Second},
		{"slow", ClassTimeout, "timeout", 1, "chat", 30 * time.Second},
		{"malformed_chat", ClassMalformed, "missing_message_content", 1, "chat", 30 * time.Second},
		{"malformed_tool", ClassMalformed, "missing_tool_calls", 2, "tool", 30 * time.Second},
	}
	for _, tc := range cases {
		t.Run(tc.mode, func(t *testing.T) {
			up.setMode(tc.mode)
			up.resetObserved()
			dir := t.TempDir()
			cfg := testConfig(up.baseURL(tc.mode))
			cfg.StatePath = filepath.Join(dir, "state", "channel-health.json")
			cfg.InboxRoot = filepath.Join(dir, "inbox")
			now := baseNow
			opts := ProbeOptions{
				Now:       func() time.Time { return now },
				Lookup:    testLookup(secret),
				Timeout:   40 * time.Millisecond,
				InboxRoot: cfg.InboxRoot,
				LaneID:    cfg.LaneID,
				Branch:    "fix/channel-health-failover-20261219",
				Commit:    "testcommit",
			}
			rep, err := ProbeAll(cfg, cfg.StatePath, opts)
			if err != nil {
				t.Fatalf("ProbeAll: %v", err)
			}
			if len(rep.Errors) != 0 {
				t.Fatalf("unexpected report errors: %v", rep.Errors)
			}
			if len(rep.Results) != 3 {
				t.Fatalf("want 3 results, got %d", len(rep.Results))
			}
			for _, r := range rep.Results {
				if r.Classification != tc.wantClass {
					t.Fatalf("%s classification=%s want %s (code=%s)", r.Channel, r.Classification, tc.wantClass, r.Code)
				}
				if tc.wantCode != "" && r.Code != tc.wantCode {
					t.Fatalf("%s code=%s want %s", r.Channel, r.Code, tc.wantCode)
				}
				if r.Requests != tc.wantReqs {
					t.Fatalf("%s requests=%d want %d", r.Channel, r.Requests, tc.wantReqs)
				}
				if r.Stage != tc.wantStage {
					t.Fatalf("%s stage=%s want %s", r.Channel, r.Stage, tc.wantStage)
				}
				if tc.wantClass == ClassOK {
					if r.State != CircuitClosed || r.CooldownUntilMS != 0 {
						t.Fatalf("%s ok result wrong state/cooldown: %+v", r.Channel, r)
					}
				} else {
					if r.State != CircuitOpen {
						t.Fatalf("%s expected open, got %s", r.Channel, r.State)
					}
					wantUntil := nowMS(now) + tc.cooldown.Milliseconds()
					if r.CooldownUntilMS != wantUntil {
						t.Fatalf("%s cooldown_until_ms=%d want %d", r.Channel, r.CooldownUntilMS, wantUntil)
					}
				}
			}
			up.mu.Lock()
			failures := append([]string(nil), up.requestFailures...)
			bearerOK := up.seenBearerOK
			toolSeen := up.seenToolRequest
			ua := up.seenUA
			session := up.seenSession
			up.mu.Unlock()
			if len(failures) != 0 {
				t.Fatalf("fake upstream request assertion failures: %v", failures)
			}
			if !bearerOK || ua != DefaultUserAgent || session != DefaultSessionID {
				t.Fatalf("gateway headers/credential injection wrong: bearer=%v ua=%q session=%q", bearerOK, ua, session)
			}
			if tc.mode == "ok" || tc.mode == "malformed_tool" {
				if !toolSeen {
					t.Fatalf("tool probe request with tools definition was not observed")
				}
			}

			// State, events, report must never contain the secret or raw body.
			stateRaw, err := os.ReadFile(cfg.StatePath)
			if err != nil {
				t.Fatal(err)
			}
			reportRaw, _ := json.Marshal(rep)
			eventsRaw := readAllFiles(t, cfg.InboxRoot)
			combined := string(stateRaw) + string(reportRaw) + eventsRaw
			if strings.Contains(combined, secret) || strings.Contains(combined, "RAW_BODY_LEAK_MARKER") {
				t.Fatalf("secret or raw upstream body leaked into persisted/report output")
			}
			if _, err := os.Stat(cfg.StatePath); err != nil {
				t.Fatalf("state file missing: %v", err)
			}
			// Event files must exist for failed transitions and carry fields.
			if tc.wantClass != ClassOK {
				evFiles, _ := filepath.Glob(filepath.Join(cfg.InboxRoot, cfg.LaneID, "*-milestone-*.json"))
				if len(evFiles) != 3 {
					t.Fatalf("want 3 transition events, got %d", len(evFiles))
				}
				raw, _ := os.ReadFile(evFiles[0])
				var ev TransitionEvent
				if err := json.Unmarshal(raw, &ev); err != nil {
					t.Fatal(err)
				}
				if ev.Kind != "milestone" || ev.Channel == "" || ev.Classification == "" ||
					ev.ToState != string(CircuitOpen) || ev.CooldownUntilMS == 0 || ev.CooldownUntil == "" {
					t.Fatalf("transition event missing channel/classification/cooldown: %+v", ev)
				}
				if ev.LaneID != cfg.LaneID || ev.Branch == "" || ev.Commit == "" {
					t.Fatalf("transition event missing lane/context: %+v", ev)
				}
			}
		})
	}
}

func TestOpenCooldownSkipHalfOpenExponentialRecovery(t *testing.T) {
	const secret = "TOP_SECRET_CHANNEL_HEALTH_HALFOPEN"
	up := newFakeUpstream(t, secret)
	up.setMode("down")
	dir := t.TempDir()
	cfg := testConfig(up.baseURL("down"))
	cfg.StatePath = filepath.Join(dir, "state.json")
	cfg.InboxRoot = filepath.Join(dir, "inbox")
	now := time.Date(2026, 12, 19, 1, 0, 0, 0, time.UTC)
	opts := ProbeOptions{
		Now:       func() time.Time { return now },
		Lookup:    testLookup(secret),
		Timeout:   time.Second,
		InboxRoot: cfg.InboxRoot,
		LaneID:    cfg.LaneID,
	}

	// First 503 failure opens with 30s short cooldown.
	rep, err := ProbeAll(cfg, cfg.StatePath, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rep.Results {
		if r.Classification != ClassUpstreamDown || r.State != CircuitOpen || r.CooldownUntilMS != nowMS(now)+30_000 {
			t.Fatalf("first failure wrong: %+v", r)
		}
	}

	// Inside cooldown: skipped, zero requests, still open.
	up.resetObserved()
	now = now.Add(10 * time.Second)
	rep, err = ProbeAll(cfg, cfg.StatePath, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rep.Results {
		if !r.Skipped || r.State != CircuitOpen || r.Requests != 0 || r.Code != "cooldown_active" {
			t.Fatalf("cooldown should skip probe: %+v", r)
		}
	}
	up.mu.Lock()
	reqs := up.requests
	up.mu.Unlock()
	if reqs != 0 {
		t.Fatalf("upstream received %d requests during cooldown", reqs)
	}

	// After cooldown expires and upstream still fails: half_open single probe
	// happens, then exponential backoff doubles to 60s and failures=2.
	now = now.Add(21 * time.Second)
	rep, err = ProbeAll(cfg, cfg.StatePath, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rep.Results {
		if r.Classification != ClassUpstreamDown || r.State != CircuitOpen || r.Requests != 1 {
			t.Fatalf("half-open failure probe wrong: %+v", r)
		}
		if r.CooldownUntilMS != nowMS(now)+60_000 {
			t.Fatalf("expected 60s second cooldown, got until %d", r.CooldownUntilMS)
		}
	}
	st, _ := LoadState(cfg.StatePath)
	for _, ch := range cfg.Channels {
		if st.Channels[ch.ID].ConsecutiveFailures != 2 {
			t.Fatalf("%s failures=%d want 2", ch.ID, st.Channels[ch.ID].ConsecutiveFailures)
		}
	}

	// Next half-open probe succeeds => closed, failures reset.
	now = now.Add(61 * time.Second)
	up.setMode("ok")
	up.resetObserved()
	rep, err = ProbeAll(cfg, cfg.StatePath, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rep.Results {
		if r.Classification != ClassOK || r.State != CircuitClosed || r.Requests != 2 || r.CooldownUntilMS != 0 {
			t.Fatalf("recovery probe wrong: %+v", r)
		}
	}
	st, _ = LoadState(cfg.StatePath)
	for _, ch := range cfg.Channels {
		cs := st.Channels[ch.ID]
		if cs.State != CircuitClosed || cs.Classification != ClassOK || cs.ConsecutiveFailures != 0 {
			t.Fatalf("%s not recovered: %+v", ch.ID, cs)
		}
	}
	events := readAllFiles(t, cfg.InboxRoot)
	for _, want := range []string{`"from_state":"open"`, `"to_state":"half_open"`, `"to_state":"closed"`, `"reason":"cooldown_elapsed"`} {
		if !strings.Contains(events, want) {
			t.Fatalf("missing transition event fragment %s in events:\n%s", want, events)
		}
	}
}

func TestAuthDisabledLongCooldownAndConfigChangeReset(t *testing.T) {
	const secret = "TOP_SECRET_CHANNEL_HEALTH_AUTH"
	up := newFakeUpstream(t, secret)
	up.setMode("auth")
	dir := t.TempDir()
	cfg := testConfig(up.baseURL("auth"))
	cfg.StatePath = filepath.Join(dir, "state.json")
	cfg.InboxRoot = filepath.Join(dir, "inbox")
	now := time.Date(2026, 12, 19, 2, 0, 0, 0, time.UTC)
	opts := ProbeOptions{
		Now:       func() time.Time { return now },
		Lookup:    testLookup(secret),
		Timeout:   time.Second,
		InboxRoot: cfg.InboxRoot,
		LaneID:    cfg.LaneID,
	}
	rep, err := ProbeAll(cfg, cfg.StatePath, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rep.Results {
		if r.Classification != ClassAuthDisabled || r.State != CircuitOpen || r.CooldownUntilMS != nowMS(now)+6*3600*1000 {
			t.Fatalf("auth_disabled cooldown wrong: %+v", r)
		}
	}
	// 5h later still skipped (long auth cooldown).
	now = now.Add(5 * time.Hour)
	up.resetObserved()
	rep, err = ProbeAll(cfg, cfg.StatePath, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rep.Results {
		if !r.Skipped || r.Classification != ClassAuthDisabled || r.Requests != 0 {
			t.Fatalf("auth cooldown should still skip after 5h: %+v", r)
		}
	}
	// Config change to a different model resets auth_disabled immediately.
	up.setMode("ok")
	up.resetObserved()
	now = now.Add(1 * time.Minute)
	cfg2 := *cfg
	cfg2.Channels = append([]Channel(nil), cfg.Channels...)
	for i := range cfg2.Channels {
		cfg2.Channels[i].Model = cfg2.Channels[i].Model + "-v2"
	}
	rep, err = ProbeAll(&cfg2, cfg2.StatePath, opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range rep.Results {
		if r.Classification != ClassOK || r.State != CircuitClosed || r.Requests != 2 {
			t.Fatalf("config change should reset auth_disabled and probe: %+v", r)
		}
	}
	events := readAllFiles(t, cfg.InboxRoot)
	for _, want := range []string{`"reason":"config_changed"`, `"from_state":"open"`, `"to_state":"half_open"`} {
		if !strings.Contains(events, want) {
			t.Fatalf("missing config-change event %s", want)
		}
	}
}

func newStateForConfig(cfg *Config, t *testing.T, now time.Time, lookup func(string) (string, bool)) *StateFile {
	t.Helper()
	st := newState()
	for _, ch := range cfg.Channels {
		st.Channels[ch.ID] = &ChannelState{
			ID:             ch.ID,
			State:          CircuitClosed,
			Classification: ClassOK,
			LastProbeAtMS:  nowMS(now),
			LastOKAtMS:     nowMS(now),
			ConfigHash:     ChannelConfigHash(ch, lookup),
		}
	}
	st.UpdatedAt = nowMS(now)
	return st
}

func TestStatusMissingIsNoDataNotHealthyAndStaleness(t *testing.T) {
	const secret = "TOP_SECRET_CHANNEL_HEALTH_STATUS"
	lookup := testLookup(secret)
	dir := t.TempDir()
	cfg := testConfig("http://127.0.0.1:1")
	cfg.StatePath = filepath.Join(dir, "missing-state.json")

	missingStatus, err := BuildStatus(cfg, cfg.StatePath, StatusOptions{Lookup: lookup})
	if err != nil {
		t.Fatalf("missing state must be empty state, not error: %v", err)
	}
	if !missingStatus.StateMissing || missingStatus.Summary.NoData != 3 || missingStatus.Summary.Healthy != 0 {
		t.Fatalf("missing state summary wrong: %+v", missingStatus.Summary)
	}
	for _, ch := range missingStatus.Channels {
		if ch.Healthy || ch.State != CircuitNoData || ch.Classification != ClassNoData || ch.Fresh {
			t.Fatalf("missing entry must be no_data/not healthy: %+v", ch)
		}
	}
	if len(missingStatus.NoDataChannels) != 3 {
		t.Fatalf("missing no_data_channels: %v", missingStatus.NoDataChannels)
	}

	// After a real successful probe against local fake upstream, status is
	// healthy and fresh; after TTL it becomes stale and not healthy.
	const secret2 = "TOP_SECRET_CHANNEL_HEALTH_STATUS2"
	up := newFakeUpstream(t, secret2)
	weird := testConfig(up.baseURL("ok"))
	weird.StatePath = filepath.Join(dir, "state.json")
	weird.InboxRoot = filepath.Join(dir, "inbox")
	now := time.Date(2026, 12, 19, 3, 0, 0, 0, time.UTC)
	lookup2 := testLookup(secret2)
	_, err = ProbeAll(weird, weird.StatePath, ProbeOptions{
		Now: func() time.Time { return now }, Lookup: lookup2,
		Timeout: time.Second, InboxRoot: weird.InboxRoot, LaneID: weird.LaneID,
	})
	if err != nil {
		t.Fatal(err)
	}
	st, err := BuildStatus(weird, weird.StatePath, StatusOptions{Now: func() time.Time { return now }, Lookup: lookup2})
	if err != nil {
		t.Fatal(err)
	}
	if st.Summary.Healthy != 3 || st.StateMissing {
		t.Fatalf("health status should be 3 healthy, got %+v", st.Summary)
	}
	for _, ch := range st.Channels {
		if !ch.Healthy || !ch.Fresh || ch.Stale || ch.LastProbeAtMS == 0 || ch.AgeS != 0 {
			t.Fatalf("fresh healthy entry wrong: %+v", ch)
		}
	}
	later := now.Add(301 * time.Second)
	st, err = BuildStatus(weird, weird.StatePath, StatusOptions{Now: func() time.Time { return later }, Lookup: lookup2})
	if err != nil {
		t.Fatal(err)
	}
	if st.Summary.Healthy != 0 || st.Summary.Unhealthy != 3 {
		t.Fatalf("stale status should be unhealthy: %+v", st.Summary)
	}
	for _, ch := range st.Channels {
		if ch.Healthy || ch.Fresh || !ch.Stale || ch.AgeS != 301 {
			t.Fatalf("stale entry wrong: %+v", ch)
		}
	}
	raw, _ := json.Marshal(st)
	if strings.Contains(string(raw), secret2) {
		t.Fatalf("secret leaked into status JSON")
	}
}

func TestDecideP0NormalVolumeRules(t *testing.T) {
	const secret = "TOP_SECRET_CHANNEL_HEALTH_DECIDE"
	lookup := testLookup(secret)
	now := time.Date(2026, 12, 19, 4, 0, 0, 0, time.UTC)
	cfg := testConfig("http://127.0.0.1:1")

	// All healthy.
	st := newStateForConfig(cfg, t, now, lookup)
	dec := Decide(cfg, st, TaskP0, now, lookup)
	if dec.Action != "dispatch" || dec.Channel != "DS" || dec.Reason != "p0_primary_ok" || dec.Degraded || dec.Alert {
		t.Fatalf("p0 healthy should prefer DS: %+v", dec)
	}
	dec = Decide(cfg, st, TaskNormal, now, lookup)
	if dec.Action != "dispatch" || dec.Channel != "TEMP_MODEL" || dec.Reason != "normal_primary_ok" || dec.Degraded {
		t.Fatalf("normal healthy should use TEMP_MODEL: %+v", dec)
	}
	dec = Decide(cfg, st, TaskVolume, now, lookup)
	if dec.Action != "dispatch" || dec.Channel != "subq" || dec.Reason != "volume_primary_ok" {
		t.Fatalf("volume healthy should use free subq: %+v", dec)
	}

	// TEMP_MODEL fails => normal falls back to subq.
	stTEMPOpen := newStateForConfig(cfg, t, now, lookup)
	stTEMPOpen.Channels["TEMP_MODEL"].State = CircuitOpen
	stTEMPOpen.Channels["TEMP_MODEL"].Classification = ClassRateLimited
	dec = Decide(cfg, stTEMPOpen, TaskNormal, now, lookup)
	if dec.Action != "dispatch" || dec.Channel != "subq" || dec.Reason != "temp_model_failed_fallback_subq" || !dec.Degraded {
		t.Fatalf("TEMP_MODEL failure must fall back to subq: %+v", dec)
	}

	// DS fails => P0 degrades to next healthy channel with alert; normal still
	// prefers TEMP_MODEL because DS is tail.
	stDSOpen := newStateForConfig(cfg, t, now, lookup)
	stDSOpen.Channels["DS"].State = CircuitOpen
	stDSOpen.Channels["DS"].Classification = ClassAuthDisabled
	dec = Decide(cfg, stDSOpen, TaskP0, now, lookup)
	if dec.Action != "dispatch" || dec.Channel != "subq" || !dec.Degraded || !dec.Alert ||
		!strings.HasPrefix(dec.Reason, "p0_primary_unhealthy_degraded_to_") {
		t.Fatalf("P0 DS failure should degrade with alert: %+v", dec)
	}
	dec = Decide(cfg, stDSOpen, TaskNormal, now, lookup)
	if dec.Channel != "TEMP_MODEL" || dec.Alert {
		t.Fatalf("normal should stay on TEMP_MODEL when only paid DS is down: %+v", dec)
	}

	// All dead => no_dispatch; P0 alerts.
	stAllDead := newStateForConfig(cfg, t, now, lookup)
	for _, ch := range cfg.Channels {
		stAllDead.Channels[ch.ID].State = CircuitOpen
		stAllDead.Channels[ch.ID].Classification = ClassUpstreamDown
	}
	dec = Decide(cfg, stAllDead, TaskP0, now, lookup)
	if dec.Action != "no_dispatch" || dec.Channel != "" || !dec.Alert || dec.Reason != "p0_no_healthy_channel" {
		t.Fatalf("P0 with no healthy should no_dispatch+alert: %+v", dec)
	}

	// Volume: both free channels dead, paid DS healthy => must NOT dispatch paid
	// DS; output no_dispatch with paid suppressed.
	stVolumePaidOnly := newStateForConfig(cfg, t, now, lookup)
	stVolumePaidOnly.Channels["subq"].State = CircuitOpen
	stVolumePaidOnly.Channels["subq"].Classification = ClassUpstreamDown
	stVolumePaidOnly.Channels["TEMP_MODEL"].State = CircuitOpen
	stVolumePaidOnly.Channels["TEMP_MODEL"].Classification = ClassUpstreamDown
	dec = Decide(cfg, stVolumePaidOnly, TaskVolume, now, lookup)
	if dec.Action != "no_dispatch" || dec.Channel != "" || !dec.Alert ||
		!strings.Contains(strings.Join(dec.Rejected, ","), "DS:paid_fallback_suppressed") ||
		dec.Reason != "volume_no_healthy_free_channel_paid_suppressed" {
		t.Fatalf("volume must not fall back to paid DS: %+v", dec)
	}

	// Volume: subq dead but TEMP_MODEL healthy => free fallback TEMP_MODEL.
	stVolumeTEMP := newStateForConfig(cfg, t, now, lookup)
	stVolumeTEMP.Channels["subq"].State = CircuitOpen
	stVolumeTEMP.Channels["subq"].Classification = ClassTimeout
	dec = Decide(cfg, stVolumeTEMP, TaskVolume, now, lookup)
	if dec.Action != "dispatch" || dec.Channel != "TEMP_MODEL" || dec.ChannelModel != "temp_model/health-model-temp_model" {
		t.Fatalf("volume should fall back to free TEMP_MODEL: %+v", dec)
	}

	// Stale entries are not eligible.
	later := now.Add(301 * time.Second)
	dec = Decide(cfg, newStateForConfig(cfg, t, now, lookup), TaskP0, later, lookup)
	if dec.Action != "no_dispatch" || !dec.Alert {
		t.Fatalf("stale P0 should no_dispatch with alert: %+v", dec)
	}
}
