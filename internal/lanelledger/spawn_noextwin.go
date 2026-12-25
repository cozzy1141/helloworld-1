package lanelledger

import "fmt"

// NOEXT landing-window judge (§1.1): after a real session is
// dispatched, its external must land within the verdict window
// (>=180s; a 70s window false-killed delayed landings). This is the
// timestamp form of JudgeNoExtWindow: dispatch time, external
// landing time and the observation clock are explicit, so a young
// no-external session is UNKNOWN pending (never FAIL), an external
// that lands at/after the window is a late-landing FAIL (not PASS),
// and missing dispatch/landing times or clock skew are UNKNOWN --
// never 0, never PASS. A definite FAIL is not masked by unknowns.

type NoExtLandingSample struct {
	LaneID         string `json:"lane_id"`
	DispatchedAtMS int64  `json:"dispatched_at_ms"`
	ExternalID     string `json:"external_id,omitempty"`
	ExternalAtMS   int64  `json:"external_at_ms,omitempty"` // 0 = landing time unknown
}

type NoExtLandingVerdict struct {
	Known         bool     `json:"known"`
	Verdict       string   `json:"verdict"` // PASS | FAIL | UNKNOWN
	Reason        string   `json:"reason,omitempty"`
	WindowSeconds int64    `json:"window_seconds"`
	Landed        int      `json:"landed"`
	Late          int      `json:"late,omitempty"`
	NoExt         int      `json:"noext,omitempty"`
	Pending       int      `json:"pending,omitempty"`
	Unknown       int      `json:"unknown,omitempty"`
	MaxLatencyMS  *int64   `json:"max_latency_ms,omitempty"`
	FailedIDs     []string `json:"failed_ids,omitempty"`
	PendingIDs    []string `json:"pending_ids,omitempty"`
	GeneratedAtMS int64    `json:"generated_at_ms,omitempty"`
}

func JudgeNoExtLanding(samples []NoExtLandingSample, nowMS, windowSeconds int64) NoExtLandingVerdict {
	if windowSeconds <= 0 {
		windowSeconds = DefaultNoExtWindowSeconds
	}
	v := NoExtLandingVerdict{Verdict: "UNKNOWN", WindowSeconds: windowSeconds, GeneratedAtMS: nowMS}
	if len(samples) == 0 {
		v.Reason = "no dispatched sessions (no denominator)"
		return v
	}
	if nowMS <= 0 {
		v.Reason = "no observation clock"
		return v
	}
	v.Known = true
	windowMS := windowSeconds * 1000
	for _, s := range samples {
		switch {
		case s.DispatchedAtMS <= 0:
			v.Unknown++
		case s.ExternalID != "" && s.ExternalAtMS > 0:
			latency := s.ExternalAtMS - s.DispatchedAtMS
			switch {
			case latency < 0:
				v.Unknown++ // clock skew, unprovable
			case latency >= windowMS:
				v.Late++
				v.FailedIDs = append(v.FailedIDs, s.LaneID)
			default:
				v.Landed++
			}
			if latency >= 0 && (v.MaxLatencyMS == nil || latency > *v.MaxLatencyMS) {
				l := latency
				v.MaxLatencyMS = &l
			}
		case s.ExternalID != "":
			v.Unknown++ // landed, but window compliance unprovable
		default:
			age := nowMS - s.DispatchedAtMS
			switch {
			case age < 0:
				v.Unknown++ // clock skew
			case age >= windowMS:
				v.NoExt++
				v.FailedIDs = append(v.FailedIDs, s.LaneID)
			default:
				v.Pending++
				v.PendingIDs = append(v.PendingIDs, s.LaneID)
			}
		}
	}
	switch {
	case v.NoExt+v.Late > 0:
		v.Verdict = "FAIL"
		v.Reason = fmt.Sprintf("noext=%d late=%d window=%ds", v.NoExt, v.Late, windowSeconds)
	case v.Pending > 0 || v.Unknown > 0:
		v.Reason = fmt.Sprintf("pending=%d unknown=%d within %ds window", v.Pending, v.Unknown, windowSeconds)
	case v.Landed > 0:
		v.Verdict = "PASS"
		v.Reason = fmt.Sprintf("all %d sessions landed external within %ds", v.Landed, windowSeconds)
	default:
		v.Reason = "no provable landing samples"
	}
	return v
}

// Judge converts to the guard evidence form (downgrade-only merge
// happens in ApplyGuardEvidence; this never upgrades).
func (v NoExtLandingVerdict) Judge() JudgeVerdict {
	return JudgeVerdict{
		Verdict: v.Verdict,
		Reason:  v.Reason,
		Failed:  v.NoExt + v.Late,
		Pending: v.Pending,
	}
}
