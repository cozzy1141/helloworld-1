package router

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/channelhealth"
)

// channelHealthFixture writes a two-channel channel-health config and state.
// subq is open, hy is closed/fresh. Hashes are computed from the loaded
// (normalized) config so they match what the gate recomputes at runtime.
func channelHealthFixture(t *testing.T, dir string, now time.Time) (cfgPath, statePath string) {
	t.Helper()
	const keyRef = "$GATE_TEST_KEY"
	t.Setenv("GATE_TEST_KEY", "gate-test-secret")
	channels := []channelhealth.Channel{
		{ID: "subq", Provider: "subq", BaseURL: "http://127.0.0.1:1", Model: "gate-subq", APIKeyRef: keyRef},
		{ID: "hy", Provider: "hy", BaseURL: "http://127.0.0.1:1", Model: "gate-hy", APIKeyRef: keyRef},
	}
	cfg := channelhealth.Config{
		Version:    1,
		FreshnessS: 300,
		Channels:   channels,
		Chains: map[string][]string{
			"p0": {"subq", "hy"}, "normal": {"subq", "hy"}, "volume": {"subq", "hy"},
		},
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	cfgPath = filepath.Join(dir, "channel-health.json")
	if err := os.WriteFile(cfgPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, _, err := channelhealth.LoadConfig(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	lookup := func(k string) (string, bool) { return os.LookupEnv(k) }
	st := &channelhealth.StateFile{Version: 1, UpdatedAt: now.UnixMilli(), Channels: map[string]*channelhealth.ChannelState{}}
	st.Channels["subq"] = &channelhealth.ChannelState{
		ID: "subq", State: channelhealth.CircuitOpen, Classification: channelhealth.ClassRateLimited,
		ConsecutiveFailures: 2, LastProbeAtMS: now.UnixMilli(),
		ConfigHash: channelhealth.ChannelConfigHash(loaded.Channels[0], lookup),
	}
	st.Channels["hy"] = &channelhealth.ChannelState{
		ID: "hy", State: channelhealth.CircuitClosed, Classification: channelhealth.ClassOK,
		LastProbeAtMS: now.UnixMilli(),
		ConfigHash:    channelhealth.ChannelConfigHash(loaded.Channels[1], lookup),
	}
	raw, err = json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	statePath = filepath.Join(dir, "channel-health-state.json")
	if err := os.WriteFile(statePath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return cfgPath, statePath
}

func setChannelState(t *testing.T, statePath string, now time.Time, mutate func(st *channelhealth.StateFile)) {
	t.Helper()
	st, err := channelhealth.LoadState(statePath)
	if err != nil {
		t.Fatal(err)
	}
	mutate(st)
	st.UpdatedAt = now.UnixMilli()
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(statePath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

// Fail-first: an open channel must be removed from the dispatch candidate set.
func TestCandidatesForConsumesChannelHealthState(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "subq", "local": true, "channel_id": "subq", "priority": 90, "session": true, "exec": true},
			{"name": "hy", "local": true, "channel_id": "hy", "priority": 50, "session": true, "exec": true},
		},
		"channel_health": map[string]any{"enabled": true, "config_path": cfgPath, "state_path": statePath},
	})
	before, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	got := rt.Candidates(context.Background(), true)
	if len(got) != 1 || got[0].Name != "hy" {
		t.Fatalf("open subq must be filtered, got %+v", got)
	}
	after, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("router gate mutated channel-health state")
	}

	// Healing subq must bring it back, in priority order.
	setChannelState(t, statePath, now, func(st *channelhealth.StateFile) {
		st.Channels["subq"].State = channelhealth.CircuitClosed
		st.Channels["subq"].Classification = channelhealth.ClassOK
		st.Channels["subq"].ConsecutiveFailures = 0
	})
	got = rt.Candidates(context.Background(), true)
	if len(got) != 2 || got[0].Name != "subq" || got[1].Name != "hy" {
		t.Fatalf("healed subq must be first, got %+v", got)
	}
}

// Fail-first: a gated backend must not be probed at all (read-only consumption).
func TestChannelHealthGateSkipsProbeForDeniedBackend(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	var deniedHits, allowedHits int32
	denied := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&deniedHits, 1)
		_, _ = w.Write([]byte(`{"ok":true,"active":0,"max_jobs":2,"sessions":0,"max_sessions":2}`))
	}))
	t.Cleanup(denied.Close)
	allowed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&allowedHits, 1)
		_, _ = w.Write([]byte(`{"ok":true,"active":0,"max_jobs":2,"sessions":0,"max_sessions":2}`))
	}))
	t.Cleanup(allowed.Close)
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "subq", "url": denied.URL, "channel_id": "subq", "priority": 90, "session": true, "exec": true},
			{"name": "hy", "url": allowed.URL, "channel_id": "hy", "priority": 50, "session": true, "exec": true},
		},
		"health_ttl_s": 30, "health_debounce": 1, "health_debounce_interval_ms": 1,
		"channel_health": map[string]any{"enabled": true, "config_path": cfgPath, "state_path": statePath},
	})
	got := rt.Candidates(context.Background(), true)
	if len(got) != 1 || got[0].Name != "hy" {
		t.Fatalf("expected only hy, got %+v", got)
	}
	if deniedHits != 0 {
		t.Fatalf("denied backend was probed %d time(s), want 0", deniedHits)
	}
	if allowedHits == 0 {
		t.Fatal("allowed backend was not probed")
	}
}

func TestChannelHealthUnmappedPolicy(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	base := map[string]any{
		"backends": []map[string]any{
			{"name": "unmapped", "local": true, "priority": 10, "session": true, "exec": true},
		},
		"channel_health": map[string]any{"enabled": true, "config_path": cfgPath, "state_path": statePath},
	}
	// UNKNOWN never kills: unmapped allows by default (2026-12-24 spec).
	rt := loadRouter(t, base)
	if got := rt.Candidates(context.Background(), true); len(got) != 1 {
		t.Fatalf("unmapped backend must default to allow (UNKNOWN), got %+v", got)
	}
	base["channel_health"].(map[string]any)["unmapped"] = "deny"
	rt = loadRouter(t, base)
	if got := rt.Candidates(context.Background(), true); len(got) != 0 {
		t.Fatalf("unmapped=deny must filter backend, got %+v", got)
	}
}

func TestChannelHealthMissingStateAllowsUnknown(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	if err := os.Remove(statePath); err != nil {
		t.Fatal(err)
	}
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "hy", "local": true, "channel_id": "hy", "priority": 10, "session": true, "exec": true},
		},
		"channel_health": map[string]any{"enabled": true, "config_path": cfgPath, "state_path": statePath},
	})
	if got := rt.Candidates(context.Background(), true); len(got) != 1 {
		t.Fatalf("missing state is UNKNOWN and must not kill candidates, got %+v", got)
	}
}

// Fail-first: shadow mode must observe a would-deny without removing the
// backend, and it must log both the reason and the <=24h cutover outlet.
func TestChannelHealthShadowDoesNotFilterAndLogsWouldDeny(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	cutover := now.Add(time.Hour).UnixMilli()
	var warnings []string
	old := Logf
	Logf = func(format string, a ...any) { warnings = append(warnings, fmt.Sprintf(format, a...)) }
	t.Cleanup(func() { Logf = old })

	before, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "subq", "local": true, "channel_id": "subq", "priority": 90, "session": true, "exec": true},
			{"name": "hy", "local": true, "channel_id": "hy", "priority": 50, "session": true, "exec": true},
		},
		"channel_health": map[string]any{
			"enabled": true, "mode": "shadow", "cutover_at_ms": cutover,
			"config_path": cfgPath, "state_path": statePath,
		},
	})
	got := rt.Candidates(context.Background(), true)
	if len(got) != 2 || got[0].Name != "subq" || got[1].Name != "hy" {
		t.Fatalf("shadow must not filter candidates, got %+v", got)
	}
	joined := strings.Join(warnings, "\n")
	if !strings.Contains(joined, "would deny") || !strings.Contains(joined, "subq") {
		t.Fatalf("shadow must log the would-deny backend, warnings=%v", warnings)
	}
	if !strings.Contains(joined, "cutover_at_ms") {
		t.Fatalf("shadow must log the cutover outlet, warnings=%v", warnings)
	}
	after, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("shadow consumer mutated channel-health state")
	}
}

// Fail-first: once the shadow deadline is reached the same gate must enforce.
func TestChannelHealthShadowCutoverEnforces(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "subq", "local": true, "channel_id": "subq", "priority": 90, "session": true, "exec": true},
			{"name": "hy", "local": true, "channel_id": "hy", "priority": 50, "session": true, "exec": true},
		},
		"channel_health": map[string]any{
			"enabled": true, "mode": "shadow", "cutover_at_ms": now.Add(-time.Second).UnixMilli(),
			"config_path": cfgPath, "state_path": statePath,
		},
	})
	got := rt.Candidates(context.Background(), true)
	if len(got) != 1 || got[0].Name != "hy" {
		t.Fatalf("expired shadow must enforce and filter subq, got %+v", got)
	}
}

// Shadow must carry a bounded outlet inside 24h. A missing or
// beyond-ceiling deadline enforces immediately — clamping to a rolling
// now+24h recomputed the deadline per decision and shadow never expired
// (2026-12-24 true-consume fix).
func TestChannelHealthShadowCutoverBoundedTo24h(t *testing.T) {
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	max := now.UnixMilli() // no outlet: enforce now
	cases := []struct {
		name string
		hc   ChannelHealthConfig
		want int64
	}{
		{"missing", ChannelHealthConfig{Mode: "shadow"}, max},
		{"too_long", ChannelHealthConfig{Mode: "shadow", CutoverAtMS: now.Add(48 * time.Hour).UnixMilli()}, max},
		{"inside", ChannelHealthConfig{Mode: "shadow", CutoverAtMS: now.Add(2 * time.Hour).UnixMilli()}, now.Add(2 * time.Hour).UnixMilli()},
		{"expired", ChannelHealthConfig{Mode: "shadow", CutoverAtMS: now.Add(-time.Minute).UnixMilli()}, now.Add(-time.Minute).UnixMilli()},
		{"enforce_has_no_shadow_outlet", ChannelHealthConfig{Mode: "enforce", CutoverAtMS: now.Add(time.Hour).UnixMilli()}, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.hc.EffectiveCutoverMS(now); got != tc.want {
				t.Fatalf("EffectiveCutoverMS=%d want %d", got, tc.want)
			}
		})
	}
}
