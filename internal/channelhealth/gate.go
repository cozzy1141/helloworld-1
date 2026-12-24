package channelhealth

import (
	"fmt"
	"strings"
	"time"
)

// GateDecision is the read-only dispatch decision for one channel. Reason is
// the HealthyForDecision reason; Classification/ErrorClass carry the unified
// probe classification and transient/permanent taxonomy into dispatch logs.
// Channel names the decided channel (empty only for nil-config/empty id).
type GateDecision struct {
	Allow          bool
	Channel        string
	Reason         string
	Classification Classification
	ErrorClass     ErrorClass
}

// unknownReasons are absence-of-evidence outcomes. UNKNOWN never kills a
// dispatch candidate: the gate denies only on positive evidence (forbidden
// model, an open/half-open breaker, a placeholder that has not passed
// observation, or a fresh above-threshold classification). Chain selection
// in Decide stays strict — it picks only proven-healthy channels — but the
// router candidate filter must not turn a dead ticker or a missing state
// file into a kill-all self-gate.
var unknownReasons = map[string]bool{
	"no_data":            true,
	"stale":              true,
	"config_changed":     true,
	"binding_unresolved": true,
	"unknown_channel":    true,
	"nil_config":         true,
}

// Gate is the read-only routing consumer of channel-health state.
//
// It answers whether channelID may be used for dispatch at now. It never
// probes an upstream, never acquires the state lock and never writes state:
// the only writer stays ProbeAll (see docs/lifecycle-registry.md).
//
// Deny requires positive evidence. Missing/stale/unmapped state is UNKNOWN
// and allows (reason preserved for the decision log), except an open
// breaker still inside its cooldown, which denies even when the last probe
// is stale — an auth_disabled cooldown (6h) far outlives the freshness TTL.
func Gate(cfg *Config, st *StateFile, channelID string, now time.Time, lookup func(string) (string, bool)) (bool, string) {
	d := GateDetailed(cfg, st, channelID, now, lookup)
	return d.Allow, d.Reason
}

// GateDetailed is Gate with the classification/error-class detail preserved
// for dispatch decision reasons. It is still strictly read-only.
func GateDetailed(cfg *Config, st *StateFile, channelID string, now time.Time, lookup func(string) (string, bool)) GateDecision {
	id := strings.TrimSpace(channelID)
	mk := func(allow bool, reason string, class Classification) GateDecision {
		if class == "" {
			class = ClassNoData
		}
		return GateDecision{
			Allow: allow, Channel: id, Reason: reason,
			Classification: class, ErrorClass: class.ErrorClass(),
		}
	}
	if cfg == nil {
		return mk(true, "nil_config", ClassNoData)
	}
	if id == "" {
		return mk(true, "unknown_channel", ClassNoData)
	}
	var ch *Channel
	for i := range cfg.Channels {
		if cfg.Channels[i].ID == id {
			ch = &cfg.Channels[i]
			break
		}
	}
	if ch == nil {
		return mk(true, "unknown_channel", ClassNoData)
	}
	if IsForbiddenChannel(*ch) {
		return mk(false, "forbidden_model", ClassForbidden)
	}
	if st == nil {
		st = newState()
	}
	cst := st.Channels[id]
	class := ClassNoData
	if cst != nil && cst.Classification != "" {
		class = cst.Classification
	}
	// Positive evidence first: an open breaker inside its cooldown denies
	// regardless of probe freshness.
	if cst != nil && cst.State == CircuitOpen && cst.CooldownUntilMS > nowMS(now) {
		return mk(false, fmt.Sprintf("%s:%s", cst.State, class), class)
	}
	ok, reason := HealthyForDecision(*ch, cst, cfg, now, lookup)
	if ok {
		return mk(true, reason, class)
	}
	if unknownReasons[reason] {
		return mk(true, reason, class)
	}
	return mk(false, reason, class)
}
