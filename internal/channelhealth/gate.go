package channelhealth

import (
	"strings"
	"time"
)

// GateDecision is the read-only dispatch decision for one channel. Reason is
// the HealthyForDecision reason; Classification/ErrorClass carry the unified
// probe classification and transient/permanent taxonomy into dispatch logs.
type GateDecision struct {
	Allow          bool
	Reason         string
	Classification Classification
	ErrorClass     ErrorClass
}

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
	d := GateDetailed(cfg, st, channelID, now, lookup)
	return d.Allow, d.Reason
}

// GateDetailed is Gate with the classification/error-class detail preserved
// for dispatch decision reasons. It is still strictly read-only.
func GateDetailed(cfg *Config, st *StateFile, channelID string, now time.Time, lookup func(string) (string, bool)) GateDecision {
	deny := func(reason string, class Classification) GateDecision {
		if class == "" {
			class = ClassNoData
		}
		return GateDecision{Reason: reason, Classification: class, ErrorClass: class.ErrorClass()}
	}
	if cfg == nil {
		return deny("nil_config", ClassNoData)
	}
	id := strings.TrimSpace(channelID)
	if id == "" {
		return deny("unknown_channel", ClassNoData)
	}
	var ch *Channel
	for i := range cfg.Channels {
		if cfg.Channels[i].ID == id {
			ch = &cfg.Channels[i]
			break
		}
	}
	if ch == nil {
		return deny("unknown_channel", ClassNoData)
	}
	if IsForbiddenChannel(*ch) {
		return deny("forbidden_model", ClassForbidden)
	}
	if st == nil {
		st = newState()
	}
	ok, reason := HealthyForDecision(*ch, st.Channels[id], cfg, now, lookup)
	class := ClassNoData
	if cst := st.Channels[id]; cst != nil && cst.Classification != "" {
		class = cst.Classification
	}
	return GateDecision{
		Allow:          ok,
		Reason:         reason,
		Classification: class,
		ErrorClass:     class.ErrorClass(),
	}
}
