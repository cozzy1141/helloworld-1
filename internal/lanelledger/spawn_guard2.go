package lanelledger

import "fmt"

// Guard phase 2: three true-row judges merged into spawn-guard.
// NOEXT verdict window >=180s (young no-external is UNKNOWN pending,
// never FAIL), poison-candidate switch true rows, checkout self-heal
// true rows. Missing evidence is UNKNOWN, never 0/PASS. Merging
// evidence into the guard verdict only downgrades, never upgrades.

const DefaultNoExtWindowSeconds = 180

type JudgeVerdict struct {
	Verdict string `json:"verdict"` // PASS | FAIL | UNKNOWN
	Reason  string `json:"reason,omitempty"`
	Failed  int    `json:"failed,omitempty"`
	Pending int    `json:"pending,omitempty"`
}

type NoExtSample struct {
	HasExternal bool
	AgeSeconds  int64
}

func JudgeNoExtWindow(samples []NoExtSample, windowSeconds int64) JudgeVerdict {
	if windowSeconds <= 0 {
		windowSeconds = DefaultNoExtWindowSeconds
	}
	if len(samples) == 0 {
		return JudgeVerdict{Verdict: "UNKNOWN", Reason: "no spawn samples (no denominator)"}
	}
	v := JudgeVerdict{Verdict: "PASS"}
	for _, s := range samples {
		if s.HasExternal {
			continue
		}
		if s.AgeSeconds >= windowSeconds {
			v.Failed++
		} else {
			v.Pending++
		}
	}
	switch {
	case v.Failed > 0:
		v.Verdict = "FAIL"
		v.Reason = fmt.Sprintf("noext>=%ds count=%d", windowSeconds, v.Failed)
	case v.Pending > 0:
		v.Verdict = "UNKNOWN"
		v.Reason = fmt.Sprintf("noext within %ds window pending=%d", windowSeconds, v.Pending)
	default:
		v.Reason = "all samples have external"
	}
	return v
}

type PoisonEvidence struct {
	Skips             int
	SuccessAfterSkip  int
	TerminalAfterSkip int
}

func JudgePoisonSwitch(ev PoisonEvidence) JudgeVerdict {
	switch {
	case ev.Skips == 0:
		return JudgeVerdict{Verdict: "UNKNOWN", Reason: "no poison-candidate skip rows yet"}
	case ev.TerminalAfterSkip > 0 && ev.SuccessAfterSkip == 0:
		return JudgeVerdict{Verdict: "FAIL", Failed: ev.TerminalAfterSkip,
			Reason: fmt.Sprintf("poison skip then terminal=%d no success", ev.TerminalAfterSkip)}
	case ev.SuccessAfterSkip > 0:
		return JudgeVerdict{Verdict: "PASS",
			Reason: fmt.Sprintf("poison skips=%d success_after=%d", ev.Skips, ev.SuccessAfterSkip)}
	default:
		return JudgeVerdict{Verdict: "UNKNOWN", Pending: ev.Skips,
			Reason: fmt.Sprintf("poison skips=%d outcome pending", ev.Skips)}
	}
}

type CheckoutEvidence struct {
	Healed      int
	Quarantined int
}

func JudgeCheckoutHeal(ev CheckoutEvidence) JudgeVerdict {
	switch {
	case ev.Healed == 0 && ev.Quarantined == 0:
		return JudgeVerdict{Verdict: "UNKNOWN", Reason: "no checkout heal/quarantine rows yet"}
	case ev.Healed > 0:
		return JudgeVerdict{Verdict: "PASS",
			Reason: fmt.Sprintf("checkout healed=%d quarantined=%d", ev.Healed, ev.Quarantined)}
	default:
		return JudgeVerdict{Verdict: "FAIL", Failed: ev.Quarantined,
			Reason: fmt.Sprintf("checkout quarantined=%d healed=0", ev.Quarantined)}
	}
}

type GuardEvidence struct {
	NoExt    JudgeVerdict `json:"noext"`
	Poison   JudgeVerdict `json:"poison"`
	Checkout JudgeVerdict `json:"checkout"`
}

// ApplyGuardEvidence downgrades a PASS guard when any phase-2 judge
// FAILs (->FAIL) or is UNKNOWN (->UNKNOWN). It never upgrades a
// FAIL/UNKNOWN guard, and empty (zero-value) judges are ignored so
// phase-1 callers keep their verdict.
func ApplyGuardEvidence(g SpawnGuard, ev GuardEvidence) SpawnGuard {
	for _, j := range []struct {
		name string
		v    JudgeVerdict
	}{{"noext", ev.NoExt}, {"poison", ev.Poison}, {"checkout", ev.Checkout}} {
		if j.v.Verdict == "" {
			continue
		}
		g.Reasons = append(g.Reasons, j.name+": "+j.v.Verdict+" "+j.v.Reason)
		if g.Verdict != "PASS" {
			continue
		}
		switch j.v.Verdict {
		case "FAIL":
			g.Verdict = "FAIL"
		case "UNKNOWN":
			g.Verdict = "UNKNOWN"
		}
	}
	return g
}
