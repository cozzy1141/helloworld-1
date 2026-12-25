// Package fourfail is the unified acceptance judge for the four failure
// classes: silent-length, false-DONE, STREAM-DROP and spawn-noext.
// Missing data is UNKNOWN, never PASS and never a zero rate.
package fourfail

type Verdict string

const (
	Pass    Verdict = "PASS"
	Fail    Verdict = "FAIL"
	Unknown Verdict = "UNKNOWN"
)

type Class string

const (
	SilentLength Class = "silent_length"
	FalseDone    Class = "false_done"
	StreamDrop   Class = "stream_drop"
	SpawnNoExt   Class = "spawn_no_ext"
)

// ClassEvidence carries observed/failure counts for one class in a window.
// Nil means not measured.
type ClassEvidence struct {
	Observed *int
	Failures *int
}

type Evidence struct {
	SilentLength ClassEvidence
	FalseDone    ClassEvidence
	StreamDrop   ClassEvidence
	SpawnNoExt   ClassEvidence
}

type ClassVerdict struct {
	Verdict  Verdict
	Observed *int
	Failures *int
	Rate     *float64 // nil when unmeasured or no denominator
	Reason   string
}

type Result struct {
	Overall Verdict
	Classes map[Class]ClassVerdict
}

func judgeClass(e ClassEvidence) ClassVerdict {
	if e.Observed == nil || e.Failures == nil {
		return ClassVerdict{Verdict: Unknown, Observed: e.Observed, Failures: e.Failures, Reason: "not_measured"}
	}
	if *e.Observed < 0 || *e.Failures < 0 || *e.Failures > *e.Observed {
		return ClassVerdict{Verdict: Unknown, Observed: e.Observed, Failures: e.Failures, Reason: "invalid_counts"}
	}
	if *e.Observed == 0 {
		return ClassVerdict{Verdict: Unknown, Observed: e.Observed, Failures: e.Failures, Reason: "no_denominator"}
	}
	rate := float64(*e.Failures) / float64(*e.Observed)
	v := Pass
	reason := "zero_failures"
	if *e.Failures > 0 {
		v = Fail
		reason = "failures_present"
	}
	return ClassVerdict{Verdict: v, Observed: e.Observed, Failures: e.Failures, Rate: &rate, Reason: reason}
}

// Judge: any FAIL -> FAIL; else any UNKNOWN -> UNKNOWN; else PASS.
func Judge(e Evidence) Result {
	classes := map[Class]ClassVerdict{
		SilentLength: judgeClass(e.SilentLength),
		FalseDone:    judgeClass(e.FalseDone),
		StreamDrop:   judgeClass(e.StreamDrop),
		SpawnNoExt:   judgeClass(e.SpawnNoExt),
	}
	overall := Pass
	for _, c := range classes {
		if c.Verdict == Fail {
			overall = Fail
		} else if c.Verdict == Unknown && overall == Pass {
			overall = Unknown
		}
	}
	return Result{Overall: overall, Classes: classes}
}
