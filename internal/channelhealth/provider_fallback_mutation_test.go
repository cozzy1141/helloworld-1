package channelhealth

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func TestProviderFallbackFromDecisionBranches(t *testing.T) {
	// primary ok, no prev
	got := ProviderFallbackFromDecision(Decision{Action: "dispatch", Channel: "gptload",
		Chain: []string{"gptload", "cpa"}}, nil)
	if got.Event != "provider_fallback_effective=gptload" || got.Degraded || got.Alert {
		t.Fatalf("primary ok %+v", got)
	}
	// recovered from all_down
	prev := &bridgedb.ProviderFallbackState{Primary: "gptload", Action: "no_dispatch"}
	got = ProviderFallbackFromDecision(Decision{Action: "dispatch", Channel: "gptload",
		Chain: []string{"gptload", "cpa"}}, prev)
	if got.Event != "provider_recovered_primary=gptload" {
		t.Fatalf("recovered from all_down %+v", got)
	}
	// still fallback, prev fallback: not recovered
	prev2 := &bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch"}
	got = ProviderFallbackFromDecision(Decision{Action: "dispatch", Channel: "cpa",
		Chain: []string{"gptload", "cpa"}}, prev2)
	if got.Event != "provider_fallback_effective=cpa" || !got.Degraded {
		t.Fatalf("still fallback %+v", got)
	}
	// empty chain + dispatch channel
	got = ProviderFallbackFromDecision(Decision{Action: "dispatch", Channel: "cpa"}, nil)
	if got.Primary != "" || got.Event != "provider_fallback_effective=cpa" {
		t.Fatalf("empty chain %+v", got)
	}
	// dispatch but no channel = all_down
	got = ProviderFallbackFromDecision(Decision{Action: "dispatch",
		Chain: []string{"gptload"}}, nil)
	if got.Event != "provider_all_down=1" || !got.Alert || got.Effective != "" {
		t.Fatalf("no channel all_down %+v", got)
	}
}

func TestProbeTickProviderFallbackTransitions(t *testing.T) {
	const secret = "PF_TRANS_SECRET"
	now := time.Date(2026, 1, 2, 17, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	store := openTickerTestDB(t, filepath.Join(dir, "bridge.db"))
	up := newFakeUpstream(t, secret)
	cfg := v2SingleConfig(up.baseURL("ok"))
	state := filepath.Join(dir, "state.json")
	run := func(id, mode string, at time.Time) bridgedb.ProviderFallbackState {
		t.Helper()
		up.setMode(mode)
		if _, _, err := RunProbeTick(context.Background(), cfg, state, store,
			TickerOptions{TickID: id, Probe: tickProbeOptions(at, secret, filepath.Join(dir, "inbox"))}); err != nil {
			t.Fatal(err)
		}
		got, err := bridgedb.ReadProviderFallbackLatest(context.Background(), store.Path(),
			at.UnixMilli()+1000, bridgedb.DefaultChannelProbeMaxAgeMS)
		if err != nil { t.Fatal(err) }
		return got
	}
	if got := run("t-ok", "ok", now); got.Status != "ok" || got.Effective != "subq" {
		t.Fatalf("ok tick %+v", got)
	}
	if got := run("t-auth", "auth", now.Add(time.Minute)); got.Status != "all_down" ||
		got.Event != "provider_all_down=1" || !got.Alert {
		t.Fatalf("auth tick all_down %+v", got)
	}
	if got := run("t-rec", "ok", now.Add(7*time.Hour)); got.Status != "ok" ||
		got.Event != "provider_recovered_primary=subq" {
		t.Fatalf("recovered tick %+v", got)
	}
}

func TestProviderFallbackFromDecisionMore(t *testing.T) {
	// prev already primary: plain effective, not recovered
	prev := &bridgedb.ProviderFallbackState{Primary: "gptload", Effective: "gptload", Action: "dispatch"}
	got := ProviderFallbackFromDecision(Decision{Action: "dispatch", Channel: "gptload",
		Chain: []string{"gptload", "cpa"}, Alert: true, GeneratedAtMS: 42,
		Rejected: []string{"cpa:timeout"}}, prev)
	if got.Event != "provider_fallback_effective=gptload" || !got.Alert ||
		got.GeneratedAtMS != 42 || len(got.Rejected) != 1 || got.Rejected[0] != "cpa:timeout" {
		t.Fatalf("prev primary exact %+v", got)
	}
	// degraded passthrough from Decision even when channel==primary
	got = ProviderFallbackFromDecision(Decision{Action: "dispatch", Channel: "gptload",
		Chain: []string{"gptload"}, Degraded: true}, nil)
	if !got.Degraded { t.Fatalf("degraded passthrough %+v", got) }
	// all_down keeps rejected + primary
	got = ProviderFallbackFromDecision(Decision{Action: "no_dispatch",
		Chain: []string{"gptload", "cpa"}, Rejected: []string{"gptload:auth", "cpa:timeout"}}, prev)
	if got.Primary != "gptload" || len(got.Rejected) != 2 || got.Event != "provider_all_down=1" {
		t.Fatalf("all_down exact %+v", got)
	}
}
