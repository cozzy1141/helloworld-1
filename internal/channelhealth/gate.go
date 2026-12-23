package channelhealth

import (
	"strings"
	"time"
)

// Gate is the read-only routing consumer of channel-health state.
//
// It answers whether channelID may be used for dispatch at now. It never
// probes an upstream, never acquires the state lock and never writes state:
// the only writer stays ProbeAll (see docs/lifecycle-registry.md).
//
// A missing state entry is denied as no_data; stale state, an open/half-open
// breaker, a changed config hash, a placeholder without observation or an
// unresolvable binding are denied with their HealthyForDecision reason.
func Gate(cfg *Config, st *StateFile, channelID string, now time.Time, lookup func(string) (string, bool)) (bool, string) {
	if cfg == nil {
		return false, "nil_config"
	}
	id := strings.TrimSpace(channelID)
	if id == "" {
		return false, "unknown_channel"
	}
	var ch *Channel
	for i := range cfg.Channels {
		if cfg.Channels[i].ID == id {
			ch = &cfg.Channels[i]
			break
		}
	}
	if ch == nil {
		return false, "unknown_channel"
	}
	if IsForbiddenChannel(*ch) {
		return false, "forbidden_model"
	}
	if st == nil {
		st = newState()
	}
	return HealthyForDecision(*ch, st.Channels[id], cfg, now, lookup)
}
