// Package actionsrelaysteer decides whether a GitHub Actions runner may
// dial out to the relay for realtime reporting and steer commands.
//
// The canary is deliberately defer-gated: connecting is allowed only when
// the canary is explicitly enabled AND empirical defer evidence exists.
// This package is the pure decision layer; it performs no I/O and never
// handles a plaintext credential (only a cred:// reference).
package actionsrelaysteer

import "strings"

// State is the runner session state a steer command acts on.
type State string

const (
	StateRunning   State = "running"
	StatePaused    State = "paused"
	StateCancelled State = "cancelled"
	StateCompleted State = "completed"
)

// Action is a steer command sent from the relay to the runner.
type Action string

const (
	ActionPause  Action = "pause"
	ActionResume Action = "resume"
	ActionCancel Action = "cancel"
)

// Config describes one runner-to-relay outbound connection attempt.
type Config struct {
	CanaryEnabled     bool
	DeferEvidence     bool
	RelayURL          string
	RunnerID          string
	SessionID         string
	TokenRef          string
	ReportIntervalSec int
}

// Decision is the outcome of a gate check. Reasons are stable machine
// codes in deterministic order; Allowed is true iff Reasons is empty.
type Decision struct {
	Allowed bool
	Reasons []string
}

// DecideConnect gates the outbound relay connection. Missing or invalid
// fields fail closed; a disabled canary or missing defer evidence defers.
func DecideConnect(c Config) Decision {
	var reasons []string
	if !c.CanaryEnabled {
		reasons = append(reasons, "canary_disabled")
	}
	if !c.DeferEvidence {
		reasons = append(reasons, "defer_evidence_missing")
	}
	if !strings.HasPrefix(c.RelayURL, "wss://") || len(c.RelayURL) <= len("wss://") {
		reasons = append(reasons, "relay_url_not_wss")
	}
	if c.RunnerID == "" {
		reasons = append(reasons, "runner_id_missing")
	}
	if c.SessionID == "" {
		reasons = append(reasons, "session_id_missing")
	}
	if !strings.HasPrefix(c.TokenRef, "cred://") || len(c.TokenRef) <= len("cred://") {
		reasons = append(reasons, "token_ref_not_cred")
	}
	if c.ReportIntervalSec < 1 || c.ReportIntervalSec > 60 {
		reasons = append(reasons, "report_interval_out_of_range")
	}
	return Decision{Allowed: len(reasons) == 0, Reasons: reasons}
}

// Report is one realtime frame from runner to relay.
type Report struct {
	Seq    int64
	Kind   string
	AtUnix int64
}

// JudgeReport validates a report frame against the previous sequence and
// the receiver clock. Timestamps may skew at most +30s and lag at most
// 120s; both boundaries are inclusive.
func JudgeReport(prevSeq int64, r Report, nowUnix int64) Decision {
	var reasons []string
	if r.Seq <= 0 {
		reasons = append(reasons, "seq_not_positive")
	} else if r.Seq <= prevSeq {
		reasons = append(reasons, "seq_not_monotonic")
	}
	if r.Kind != "heartbeat" && r.Kind != "progress" && r.Kind != "steer_ack" {
		reasons = append(reasons, "kind_invalid")
	}
	if nowUnix <= 0 {
		reasons = append(reasons, "now_missing")
	} else if r.AtUnix <= 0 {
		reasons = append(reasons, "timestamp_missing")
	} else if r.AtUnix > nowUnix+30 {
		reasons = append(reasons, "timestamp_future")
	} else if r.AtUnix < nowUnix-120 {
		reasons = append(reasons, "timestamp_stale")
	}
	return Decision{Allowed: len(reasons) == 0, Reasons: reasons}
}

// Steer is one command from relay to runner.
type Steer struct {
	ID          string
	Seq         int64
	Action      Action
	ExpiresUnix int64
}

// ApplySteer validates and applies a steer command. On any rejection the
// original state is returned unchanged. Terminal states reject all actions.
func ApplySteer(state State, lastSeq int64, s Steer, nowUnix int64) (State, Decision) {
	var reasons []string
	if s.ID == "" {
		reasons = append(reasons, "steer_id_missing")
	}
	if s.Seq <= 0 {
		reasons = append(reasons, "seq_not_positive")
	} else if s.Seq <= lastSeq {
		reasons = append(reasons, "seq_not_monotonic")
	}
	if s.ExpiresUnix <= nowUnix {
		reasons = append(reasons, "steer_expired")
	}
	next, ok := transition(state, s.Action)
	if s.Action != ActionPause && s.Action != ActionResume && s.Action != ActionCancel {
		reasons = append(reasons, "action_invalid")
	} else if !ok {
		reasons = append(reasons, "transition_invalid")
	}
	if len(reasons) > 0 {
		return state, Decision{Allowed: false, Reasons: reasons}
	}
	return next, Decision{Allowed: true}
}

func transition(state State, a Action) (State, bool) {
	switch {
	case state == StateRunning && a == ActionPause:
		return StatePaused, true
	case state == StatePaused && a == ActionResume:
		return StateRunning, true
	case (state == StateRunning || state == StatePaused) && a == ActionCancel:
		return StateCancelled, true
	}
	return state, false
}
