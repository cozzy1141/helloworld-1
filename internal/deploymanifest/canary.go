package deploymanifest

import "strings"

// Trunk gate-3: canary two gates. Health gate may enable; effect gate is
// post-enable acceptance. Health failure rolls back immediately; effect
// failure rolls back only after the canary window elapsed, before that the
// decision is hold (never keep, never rollback on missing evidence alone).
type CanaryAction string

const (
	CanaryKeep     CanaryAction = "keep"
	CanaryRollback CanaryAction = "rollback"
	CanaryHold     CanaryAction = "hold"
	CanaryUnknown  CanaryAction = "unknown"
)

const MaxFirstFrameSec = 120.0

type HealthGate struct {
	Healthy       bool   `json:"healthy"`
	ObservedImage string `json:"observed_image"`
	TrueRowsDelta int64  `json:"true_rows_delta"`
	FlagReadback  string `json:"flag_readback"`
	FatalCount    int64  `json:"fatal_count"`
}

type EffectGate struct {
	External      string   `json:"external"`
	FirstFrameSec *float64 `json:"first_frame_sec"`
	FramesDelta   int64    `json:"frames_delta"`
	Gate0Pass     bool     `json:"gate0_pass"`
	WindowElapsed bool     `json:"window_elapsed"`
}

type CanaryDecision struct {
	Action     CanaryAction     `json:"action"`
	HealthPass bool             `json:"health_pass"`
	EffectPass bool             `json:"effect_pass"`
	Reasons    []string         `json:"reasons"`
	Rollback   *DeclarativeSpec `json:"rollback,omitempty"`
}

func healthReasons(s DeclarativeSpec, h HealthGate) []string {
	var r []string
	if !h.Healthy {
		r = append(r, "unhealthy")
	}
	if h.FatalCount > 0 {
		r = append(r, "fatal_count>0")
	}
	if h.ObservedImage != s.Image {
		r = append(r, "observed_image_mismatch")
	}
	if strings.TrimSpace(h.FlagReadback) == "" {
		r = append(r, "flag_readback_missing")
	}
	if h.TrueRowsDelta <= 0 {
		r = append(r, "true_rows_delta<=0")
	}
	return r
}

func effectReasons(e EffectGate) []string {
	var r []string
	if !strings.HasPrefix(e.External, "acp-") || len(e.External) < 12 {
		r = append(r, "external_not_acp_id")
	}
	if e.FirstFrameSec == nil {
		r = append(r, "first_frame_missing")
	} else if *e.FirstFrameSec <= 0 || *e.FirstFrameSec > MaxFirstFrameSec {
		r = append(r, "first_frame_out_of_window")
	}
	if e.FramesDelta <= 0 {
		r = append(r, "frames_delta<=0")
	}
	if !e.Gate0Pass {
		r = append(r, "gate0_fail")
	}
	return r
}

// DecideCanary is the gate-3 judge. Invalid spec is UNKNOWN with no
// rollback target invented; rollback always swaps to PreviousImage via
// RollbackPlan (layer-1 declarative rollback).
func DecideCanary(s DeclarativeSpec, h HealthGate, e EffectGate) CanaryDecision {
	if err := ValidateDeclarativeSpec(s); err != nil {
		return CanaryDecision{Action: CanaryUnknown, Reasons: []string{"invalid_spec:" + err.Error()}}
	}
	hr, er := healthReasons(s, h), effectReasons(e)
	d := CanaryDecision{HealthPass: len(hr) == 0, EffectPass: len(er) == 0}
	rollback := func(reasons []string) CanaryDecision {
		plan, _ := RollbackPlan(s)
		d.Action, d.Reasons, d.Rollback = CanaryRollback, reasons, &plan
		return d
	}
	if !d.HealthPass {
		return rollback(hr)
	}
	if d.EffectPass {
		d.Action, d.Reasons = CanaryKeep, []string{"health_pass", "effect_pass"}
		return d
	}
	if e.WindowElapsed {
		return rollback(er)
	}
	d.Action, d.Reasons = CanaryHold, append([]string{"effect_pending"}, er...)
	return d
}
