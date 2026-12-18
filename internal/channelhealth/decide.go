package channelhealth

import (
	"fmt"
	"os"
	"time"
)

// Decision is the routing recommendation for one task class. It is pure
// output: this package never dispatches tasks or mutates the queue.
type Decision struct {
	GeneratedAt     string    `json:"generated_at"`
	GeneratedAtMS   int64     `json:"generated_at_ms"`
	Class           TaskClass `json:"class"`
	Action          string    `json:"action"` // dispatch | no_dispatch
	Channel         string    `json:"channel,omitempty"`
	ChannelModel    string    `json:"channel_model,omitempty"`
	ChannelState    string    `json:"channel_state,omitempty"`
	Reason          string    `json:"reason"`
	Alert           bool      `json:"alert"`
	Degraded        bool      `json:"degraded"`
	Chain           []string  `json:"chain"`
	Rejected        []string  `json:"rejected"`
	Alerts          []string  `json:"alerts,omitempty"`
	CooldownUntilMS int64     `json:"cooldown_until_ms,omitempty"`
	CooldownUntil   string    `json:"cooldown_until,omitempty"`
	FreshnessTTLMS  int64     `json:"freshness_ttl_ms"`
}

// Decide applies the channel-health failover rules for class:
//   - p0: always prefer DS; degrade only when DS is unusable, with alert.
//   - normal: TEMP_MODEL first; on failure fall back to subq (then chain tail).
//   - volume: free channels only; never auto-switch to paid DS (no_dispatch).
//   - deepseek-v4.1-flash-1214 is rejected in code even if injected manually.
func Decide(cfg *Config, st *StateFile, class TaskClass, now time.Time, lookup func(string) (string, bool)) Decision {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	if lookup == nil {
		lookup = os.LookupEnv
	}
	if st == nil {
		st = newState()
	}
	now = now.UTC()
	dec := Decision{
		GeneratedAt:    now.Format(time.RFC3339Nano),
		GeneratedAtMS:  nowMS(now),
		Class:          class,
		Action:         "no_dispatch",
		Rejected:       []string{},
		Chain:          []string{},
		FreshnessTTLMS: (time.Duration(cfg.FreshnessS) * time.Second).Milliseconds(),
	}
	if cfg == nil {
		dec.Reason = "nil_config"
		dec.Alert = true
		return dec
	}
	if dec.FreshnessTTLMS <= 0 {
		dec.FreshnessTTLMS = DefaultFreshness.Milliseconds()
	}
	chain, ok := cfg.Chains[string(class)]
	if !ok || len(chain) == 0 {
		dec.Reason = "unknown_task_class"
		dec.Alert = true
		dec.Alerts = append(dec.Alerts, fmt.Sprintf("unknown task class %q", class))
		return dec
	}
	dec.Chain = append(dec.Chain, chain...)
	byID := make(map[string]Channel, len(cfg.Channels))
	for _, ch := range cfg.Channels {
		byID[ch.ID] = ch
	}
	var suppressedPaid bool
	var selected *Channel
	var selectedState *ChannelState
	for _, id := range chain {
		if IsForbiddenModel(id) {
			dec.Rejected = append(dec.Rejected, id+":forbidden_model")
			dec.Alert = true
			dec.Alerts = append(dec.Alerts, fmt.Sprintf("forbidden model %s rejected from chain", ForbiddenModel))
			continue
		}
		ch, exists := byID[id]
		if !exists {
			dec.Rejected = append(dec.Rejected, id+":unknown_channel")
			continue
		}
		if IsForbiddenModel(ch.Model) || IsForbiddenModel(ch.CanonicalModelRef()) {
			dec.Rejected = append(dec.Rejected, id+":forbidden_model")
			dec.Alert = true
			dec.Alerts = append(dec.Alerts, fmt.Sprintf("forbidden model %s rejected in channel %s", ForbiddenModel, id))
			continue
		}
		if class == TaskVolume && (ch.Paid || ch.ID == "DS") {
			suppressedPaid = true
			dec.Rejected = append(dec.Rejected, id+":paid_fallback_suppressed")
			continue
		}
		cst := st.Channels[ch.ID]
		healthy, why := HealthyForDecision(ch, cst, cfg, now, lookup)
		if !healthy {
			dec.Rejected = append(dec.Rejected, id+":"+why)
			continue
		}
		chCopy := ch
		selected = &chCopy
		selectedState = cst
		break
	}
	if selected == nil {
		switch class {
		case TaskVolume:
			dec.Reason = "volume_no_healthy_free_channel"
			if suppressedPaid {
				dec.Reason = "volume_no_healthy_free_channel_paid_suppressed"
			}
			dec.Alert = true
			dec.Alerts = append(dec.Alerts, "volume task not dispatched; paid DS fallback suppressed")
		case TaskP0:
			dec.Reason = "p0_no_healthy_channel"
			dec.Alert = true
			dec.Alerts = append(dec.Alerts, "P0 task has no healthy channel")
		default:
			dec.Reason = "no_healthy_channel"
			dec.Alert = true
		}
		return dec
	}
	dec.Action = "dispatch"
	dec.Channel = selected.ID
	dec.ChannelModel = selected.CanonicalModelRef()
	dec.ChannelState = string(selectedState.State)
	dec.CooldownUntilMS = selectedState.CooldownUntilMS
	dec.CooldownUntil = msToISO(selectedState.CooldownUntilMS)
	primary := chain[0]
	switch class {
	case TaskP0:
		if selected.ID == primary {
			dec.Reason = "p0_primary_ok"
		} else {
			dec.Degraded = true
			dec.Alert = true
			dec.Reason = "p0_primary_unhealthy_degraded_to_" + selected.ID
			dec.Alerts = append(dec.Alerts, fmt.Sprintf("P0 degraded from %s to %s", primary, selected.ID))
		}
	case TaskNormal:
		if selected.ID == primary {
			dec.Reason = "normal_primary_ok"
		} else if primary == "TEMP_MODEL" && selected.ID == "subq" {
			dec.Degraded = true
			dec.Reason = "temp_model_failed_fallback_subq"
		} else {
			dec.Degraded = true
			dec.Reason = "normal_fallback_" + selected.ID
		}
	case TaskVolume:
		if selected.ID == primary {
			dec.Reason = "volume_primary_ok"
		} else {
			dec.Degraded = true
			dec.Reason = "volume_fallback_" + selected.ID
		}
	default:
		dec.Reason = "dispatch_fallback_" + selected.ID
	}
	return dec
}
