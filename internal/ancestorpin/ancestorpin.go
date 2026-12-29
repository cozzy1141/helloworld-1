// Package ancestorpin is trunk gate #10: ancestor verification against a
// pinned baseline. RED stub: types only, verdicts not yet implemented.
package ancestorpin

import "io"

type Verdict string

const (
	Pass    Verdict = "PASS"
	Fail    Verdict = "FAIL"
	Unknown Verdict = "UNKNOWN"
)

type Input struct {
	Candidate      string
	PinnedBaseline string
	Ancestors      []string
	AncestorsKnown bool
}

type Result struct {
	Verdict        Verdict
	Reason         string
	Candidate      string
	PinnedBaseline string
	AncestorCount  *int
}

func Check(in Input) Result {
	return Result{Verdict: Unknown, Reason: "not_implemented",
		Candidate: in.Candidate, PinnedBaseline: in.PinnedBaseline}
}

func Pin(existing, observed string) Result {
	return Result{Verdict: Unknown, Reason: "not_implemented", PinnedBaseline: existing}
}

func Run(args []string, stdout io.Writer) int { return 2 }
