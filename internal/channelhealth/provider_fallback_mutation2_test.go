package channelhealth

import (
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// S1/S3 exact recovery branches: each prev combination classified exactly.
func TestProviderFallbackRecoveryBranchMatrix(t *testing.T) {
	dec := Decision{Action: "dispatch", Channel: "gptload", Chain: []string{"gptload", "cpa"}}
	cases := []struct {
		prev  *bridgedb.ProviderFallbackState
		event string
	}{
		{nil, "provider_fallback_effective=gptload"},
		{&bridgedb.ProviderFallbackState{Effective: "cpa", Action: "dispatch"}, "provider_recovered_primary=gptload"},
		{&bridgedb.ProviderFallbackState{Effective: "", Action: "no_dispatch"}, "provider_recovered_primary=gptload"},
		{&bridgedb.ProviderFallbackState{Effective: "gptload", Action: "no_dispatch"}, "provider_recovered_primary=gptload"},
		{&bridgedb.ProviderFallbackState{Effective: "cpa", Action: "no_dispatch"}, "provider_recovered_primary=gptload"},
		{&bridgedb.ProviderFallbackState{Effective: "", Action: "dispatch"}, "provider_fallback_effective=gptload"},
		{&bridgedb.ProviderFallbackState{Effective: "gptload", Action: "dispatch"}, "provider_fallback_effective=gptload"},
		{&bridgedb.ProviderFallbackState{}, "provider_fallback_effective=gptload"},
	}
	for i, c := range cases {
		got := ProviderFallbackFromDecision(dec, c.prev)
		if got.Event != c.event || got.Effective != "gptload" || got.Primary != "gptload" ||
			got.Action != "dispatch" || got.Alert || got.Degraded {
			t.Fatalf("case %d got %+v want event %s", i, got, c.event)
		}
	}
	// Fallback channel never counts as recovered, whatever prev was.
	prev := &bridgedb.ProviderFallbackState{Effective: "", Action: "no_dispatch"}
	got := ProviderFallbackFromDecision(
		Decision{Action: "dispatch", Channel: "cpa", Chain: []string{"gptload", "cpa"}}, prev)
	if got.Event != "provider_fallback_effective=cpa" || !got.Degraded || got.Alert {
		t.Fatalf("fallback after all_down exact %+v", got)
	}
	// Empty chain: primary unknown, dispatch to a channel is plain effective
	// and not degraded; no_dispatch is all_down with empty primary.
	got = ProviderFallbackFromDecision(Decision{Action: "dispatch", Channel: "cpa"}, prev)
	if got.Primary != "" || got.Event != "provider_fallback_effective=cpa" || got.Degraded {
		t.Fatalf("empty chain dispatch %+v", got)
	}
	got = ProviderFallbackFromDecision(Decision{Action: "no_dispatch"}, nil)
	if got.Primary != "" || got.Effective != "" || !got.Alert || got.Degraded ||
		got.Event != "provider_all_down=1" || got.Action != "no_dispatch" {
		t.Fatalf("empty chain all_down %+v", got)
	}
	// Non-dispatch action with a channel still all_down and clears effective.
	got = ProviderFallbackFromDecision(
		Decision{Action: "hold", Channel: "cpa", Chain: []string{"gptload", "cpa"}}, nil)
	if got.Effective != "" || !got.Alert || got.Event != "provider_all_down=1" || got.Action != "hold" {
		t.Fatalf("non-dispatch clears effective %+v", got)
	}
	// Dispatch with empty channel: all_down, degraded stays as decided (false).
	got = ProviderFallbackFromDecision(
		Decision{Action: "dispatch", Chain: []string{"gptload", "cpa"}}, nil)
	if got.Effective != "" || !got.Alert || got.Degraded || got.Primary != "gptload" {
		t.Fatalf("empty channel exact %+v", got)
	}
}

// Rejected is copied, not aliased; nil stays empty; fields passthrough exact.
func TestProviderFallbackRejectedCopyExact(t *testing.T) {
	dec := Decision{Action: "dispatch", Channel: "cpa", Chain: []string{"gptload", "cpa"},
		Rejected: []string{"gptload:auth", "cpa:timeout"}, GeneratedAtMS: 99, Alert: true}
	got := ProviderFallbackFromDecision(dec, nil)
	dec.Rejected[0] = "mutated"
	if len(got.Rejected) != 2 || got.Rejected[0] != "gptload:auth" || got.Rejected[1] != "cpa:timeout" {
		t.Fatalf("rejected must be copy %+v", got.Rejected)
	}
	if got.GeneratedAtMS != 99 || !got.Alert || !got.Degraded || got.Action != "dispatch" {
		t.Fatalf("passthrough exact %+v", got)
	}
	got = ProviderFallbackFromDecision(Decision{Action: "dispatch", Channel: "gptload",
		Chain: []string{"gptload"}}, nil)
	if len(got.Rejected) != 0 || got.GeneratedAtMS != 0 {
		t.Fatalf("nil rejected exact %+v", got)
	}
}
