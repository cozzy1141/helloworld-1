package lanelledger

import "fmt"

// Supply recovery judge: agents/frames dual-snapshot recovery.
// Recovery is PASS only when agents>0 AND frames>0 hold across a
// sustained tail window (>= sustainSeconds, >=2 known snapshots, no
// zero dip inside the tail). A single >0 blip that falls back to
// zero is flapping (FAIL), a young recovery is UNKNOWN pending,
// missing/unknown evidence is UNKNOWN -- never PASS, never 0%.

const DefaultSupplySustainSeconds = 300

type SupplySnapshot struct {
	AtMS   int64 `json:"at_ms"`
	Agents int   `json:"agents"`
	Frames int   `json:"frames"`
	Known  bool  `json:"known"`
}

type SupplyVerdict struct {
	Verdict          string `json:"verdict"` // PASS | FAIL | UNKNOWN
	Reason           string `json:"reason,omitempty"`
	Flaps            int    `json:"flaps,omitempty"`
	Pending          int    `json:"pending,omitempty"`
	SustainedSeconds int64  `json:"sustained_seconds,omitempty"`
	Known            bool   `json:"known"`
	GeneratedAtMS    int64  `json:"generated_at_ms,omitempty"`
}

func (s SupplySnapshot) up() bool { return s.Known && s.Agents > 0 && s.Frames > 0 }

func JudgeSupplyRecovery(snaps []SupplySnapshot, sustainSeconds int64) SupplyVerdict {
	if sustainSeconds <= 0 {
		sustainSeconds = DefaultSupplySustainSeconds
	}
	var known []SupplySnapshot
	for _, s := range snaps {
		if s.Known {
			known = append(known, s)
		}
	}
	if len(known) == 0 {
		return SupplyVerdict{Verdict: "UNKNOWN", Reason: "no known agents/frames snapshots (no denominator)"}
	}
	flaps := 0
	for i := 1; i < len(known); i++ {
		if known[i-1].up() && !known[i].up() {
			flaps++
		}
	}
	last := known[len(known)-1]
	if !last.up() {
		if flaps > 0 {
			return SupplyVerdict{Verdict: "FAIL", Flaps: flaps,
				Reason: fmt.Sprintf("supply flapping: recovered then fell to agents=%d frames=%d flaps=%d", last.Agents, last.Frames, flaps)}
		}
		return SupplyVerdict{Verdict: "FAIL",
			Reason: fmt.Sprintf("supply still down agents=%d frames=%d (no true-row denominator)", last.Agents, last.Frames)}
	}
	// Sustained tail: walk back while up.
	start := len(known) - 1
	for start > 0 && known[start-1].up() {
		start--
	}
	sustained := (last.AtMS - known[start].AtMS) / 1000
	if len(known)-start >= 2 && sustained >= sustainSeconds {
		return SupplyVerdict{Verdict: "PASS", Flaps: flaps, SustainedSeconds: sustained,
			Reason: fmt.Sprintf("agents=%d frames=%d sustained %ds>=%ds", last.Agents, last.Frames, sustained, sustainSeconds)}
	}
	return SupplyVerdict{Verdict: "UNKNOWN", Flaps: flaps, Pending: 1, SustainedSeconds: sustained,
		Reason: fmt.Sprintf("recovery young: sustained %ds<%ds or single snapshot, pending", sustained, sustainSeconds)}
}

// ApplySupplyEvidence downgrades a PASS guard on non-PASS supply
// verdict; never upgrades. Empty verdict ignored.
func ApplySupplyEvidence(g SpawnGuard, v SupplyVerdict) SpawnGuard {
	if v.Verdict == "" {
		return g
	}
	g.Reasons = append(g.Reasons, "supply: "+v.Verdict+" "+v.Reason)
	if g.Verdict != "PASS" {
		return g
	}
	if v.Verdict == "FAIL" || v.Verdict == "UNKNOWN" {
		g.Verdict = v.Verdict
	}
	return g
}
