package channelhealth

import "github.com/stickland1101/bridge/internal/bridgedb"

// ProviderFallbackFromDecision converts one Decide outcome into the persisted
// provider-fallback event. Recovery (prev effective was not primary, now
// primary again) gets its own literal so true-row probes can distinguish
// fallback, all-down and recovered on the production persistent surface.
// The STABLE_MODEL binding is never rewritten here or anywhere in failover.
func ProviderFallbackFromDecision(dec Decision, prev *bridgedb.ProviderFallbackState) bridgedb.ProviderFallbackState {
	primary := ""
	if len(dec.Chain) > 0 {
		primary = dec.Chain[0]
	}
	out := bridgedb.ProviderFallbackState{
		Primary:       primary,
		Effective:     dec.Channel,
		Action:        dec.Action,
		Alert:         dec.Alert,
		Degraded:      dec.Degraded || (dec.Channel != "" && primary != "" && dec.Channel != primary),
		Rejected:      append([]string(nil), dec.Rejected...),
		GeneratedAtMS: dec.GeneratedAtMS,
	}
	switch {
	case dec.Action != "dispatch" || dec.Channel == "":
		out.Effective = ""
		out.Alert = true
		out.Event = "provider_all_down=1"
	case prev != nil && primary != "" && dec.Channel == primary &&
		prev.Effective != "" && prev.Effective != primary:
		out.Event = "provider_recovered_primary=" + primary
	case prev != nil && primary != "" && dec.Channel == primary && prev.Action == "no_dispatch":
		out.Event = "provider_recovered_primary=" + primary
	default:
		out.Event = "provider_fallback_effective=" + dec.Channel
	}
	return out
}
