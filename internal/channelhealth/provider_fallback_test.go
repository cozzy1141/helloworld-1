package channelhealth

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// S4 wiring: ticker tick -> Decide(normal) -> DB 持久事件; S5 STABLE 绑定不改写。
func TestProbeTickPersistsProviderFallbackDecision(t *testing.T) {
	const secret = "PF_SECRET"
	now := time.Date(2026, 1, 2, 16, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	store := openTickerTestDB(t, filepath.Join(dir, "bridge.db"))
	up := newFakeUpstream(t, secret)
	up.setMode("ok")
	cfg := v2SingleConfig(up.baseURL("ok"))
	if _, _, err := RunProbeTick(context.Background(), cfg, filepath.Join(dir, "state.json"),
		store, TickerOptions{TickID: "pf-ok", Probe: tickProbeOptions(now, secret, filepath.Join(dir, "inbox"))}); err != nil {
		t.Fatal(err)
	}
	got, err := bridgedb.ReadProviderFallbackLatest(context.Background(), store.Path(),
		now.UnixMilli()+1000, bridgedb.DefaultChannelProbeMaxAgeMS)
	if err != nil || got.Status != "ok" || got.Effective != "subq" || got.Primary != "subq" ||
		!strings.Contains(got.Event, "provider_fallback_effective=subq") {
		t.Fatalf("tick must persist Decide effective, got %+v err=%v", got, err)
	}
}

// S1/S3/恢复事件分类(纯函数): primary 生效/全挂/prev 非 primary 现 primary=恢复。
func TestProviderFallbackFromDecisionEvents(t *testing.T) {
	dec := Decision{Action: "dispatch", Channel: "gptload", Chain: []string{"gptload", "cpa"}, GeneratedAtMS: 5}
	prev := &bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch"}
	got := ProviderFallbackFromDecision(dec, prev)
	if got.Event != "provider_recovered_primary=gptload" || got.Effective != "gptload" {
		t.Fatalf("recovered want, got %+v", got)
	}
	dec2 := Decision{Action: "no_dispatch", Alert: true, Chain: []string{"gptload", "cpa"}, Rejected: []string{"gptload:timeout"}}
	got = ProviderFallbackFromDecision(dec2, nil)
	if got.Event != "provider_all_down=1" || got.Effective != "" || !got.Alert {
		t.Fatalf("all_down want, got %+v", got)
	}
	dec3 := Decision{Action: "dispatch", Channel: "cpa", Chain: []string{"gptload", "cpa"}, Degraded: true}
	got = ProviderFallbackFromDecision(dec3, nil)
	if got.Event != "provider_fallback_effective=cpa" || !got.Degraded {
		t.Fatalf("fallback want, got %+v", got)
	}
}
