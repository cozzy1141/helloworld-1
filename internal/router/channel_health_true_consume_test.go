package router

// Fail-first acceptance for PLAN §2.2 channel-health true consumption:
// shadow without a bounded outlet enforces instead of rolling +24h forever,
// UNKNOWN (missing state / unmapped) does not kill candidates, and every
// gate denial lands a queryable decision-log true row.

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAcceptShadowWithoutOutletEnforces(t *testing.T) {
	now := time.Date(2026, 12, 24, 16, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name string
		hc   ChannelHealthConfig
	}{
		{"missing_deadline", ChannelHealthConfig{Mode: "shadow"}},
		{"deadline_beyond_24h", ChannelHealthConfig{Mode: "shadow", CutoverAtMS: now.Add(48 * time.Hour).UnixMilli()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.hc.EffectiveCutoverMS(now); got > now.UnixMilli() {
				t.Fatalf("shadow without bounded outlet must enforce now, cutover=%d now=%d", got, now.UnixMilli())
			}
		})
	}
	// A deadline inside the window is honoured as-is.
	hc := ChannelHealthConfig{Mode: "shadow", CutoverAtMS: now.Add(2 * time.Hour).UnixMilli()}
	if got := hc.EffectiveCutoverMS(now); got != now.Add(2*time.Hour).UnixMilli() {
		t.Fatalf("in-window cutover changed: %d", got)
	}
}

func TestAcceptShadowNoOutletFiltersCandidates(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "subq", "local": true, "channel_id": "subq", "priority": 90, "session": true, "exec": true},
			{"name": "hy", "local": true, "channel_id": "hy", "priority": 50, "session": true, "exec": true},
		},
		"channel_health": map[string]any{
			"enabled": true, "mode": "shadow", // no cutover_at_ms: no outlet
			"config_path": cfgPath, "state_path": statePath,
		},
	})
	got := rt.Candidates(context.Background(), true)
	if len(got) != 1 || got[0].Name != "hy" {
		t.Fatalf("shadow without outlet must enforce and filter subq, got %+v", got)
	}
}

func TestAcceptUnknownStateDoesNotKillCandidates(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	if err := os.Remove(statePath); err != nil {
		t.Fatal(err)
	}
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "hy", "local": true, "channel_id": "hy", "priority": 10, "session": true, "exec": true},
			{"name": "unmapped", "local": true, "priority": 5, "session": true, "exec": true},
		},
		"channel_health": map[string]any{"enabled": true, "config_path": cfgPath, "state_path": statePath},
	})
	got := rt.Candidates(context.Background(), true)
	if len(got) != 2 {
		t.Fatalf("UNKNOWN state/unmapped must not kill candidates, got %+v", got)
	}
}

func TestAcceptGateDenialLandsDecisionLogRow(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	cfgPath, statePath := channelHealthFixture(t, dir, now)
	logPath := filepath.Join(dir, "decisions.jsonl")
	rt := loadRouter(t, map[string]any{
		"backends": []map[string]any{
			{"name": "subq", "local": true, "channel_id": "subq", "priority": 90, "session": true, "exec": true},
			{"name": "hy", "local": true, "channel_id": "hy", "priority": 50, "session": true, "exec": true},
		},
		"channel_health": map[string]any{
			"enabled": true, "config_path": cfgPath, "state_path": statePath,
			"decision_log_path": logPath,
		},
	})
	got := rt.Candidates(context.Background(), true)
	if len(got) != 1 || got[0].Name != "hy" {
		t.Fatalf("enforce must filter subq, got %+v", got)
	}
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("decision log true row missing: %v", err)
	}
	found := false
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatalf("decision log line not JSON: %q", line)
		}
		if row["channel"] == "subq" && row["action"] == "deny" &&
			row["classification"] == "rate_limited" && row["reason"] != "" && row["reason"] != nil {
			found = true
		}
	}
	if !found {
		t.Fatalf("no deny true row for subq in decision log:\n%s", raw)
	}
}
