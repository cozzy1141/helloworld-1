package taskshadow

import (
	"testing"
	"time"
)

func cleanReport() Report {
	a, e := int64(0), int64(0)
	return Diff(
		[]Record{{TaskID: "t1", State: "queued", Attempts: &a, Epoch: &e}},
		[]Record{{TaskID: "t1", State: "queued", Attempts: &a, Epoch: &e}},
	)
}

func TestEvaluateExitClean(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	dec := EvaluateExit(cleanReport(), ExitOptions{
		Now: now, CutoverAt: now.Add(time.Hour), DeleteAt: now.Add(2 * time.Hour), Owner: "lane-1",
	})
	if !dec.CanExit || dec.Reason != "" {
		t.Fatalf("decision = %+v, want clean exit", dec)
	}
}

func TestEvaluateExitBlockers(t *testing.T) {
	now := time.Unix(1700000000, 0).UTC()
	good := ExitOptions{Now: now, CutoverAt: now.Add(time.Hour), DeleteAt: now.Add(2 * time.Hour), Owner: "lane-1"}
	cases := []struct {
		name string
		rep  Report
		opt  ExitOptions
		want string
	}{
		{"diff", Report{StateMismatch: 1}, good, "DIFF:1"},
		{"unknown", Report{Unknown: 2}, good, "UNKNOWN:2"},
		{"stale", Report{Stale: 1}, good, "STALE:1"},
		{"dual", cleanReport(), func() ExitOptions { o := good; o.DualWrite = true; return o }(), "DUAL_WRITE"},
		{"owner", cleanReport(), func() ExitOptions { o := good; o.Owner = ""; return o }(), "OWNER_UNSET"},
		{"cutover", cleanReport(), func() ExitOptions { o := good; o.CutoverAt = now.Add(25 * time.Hour); return o }(), "CUTOVER_WINDOW"},
		{"delete", cleanReport(), func() ExitOptions { o := good; o.DeleteAt = now.Add(25 * time.Hour); return o }(), "DELETE_WINDOW"},
		{"order", cleanReport(), func() ExitOptions {
			o := good
			o.CutoverAt = now.Add(2 * time.Hour)
			o.DeleteAt = now.Add(time.Hour)
			return o
		}(), "DELETE_BEFORE_CUTOVER"},
		{"now", cleanReport(), func() ExitOptions { o := good; o.Now = time.Time{}; return o }(), "NOW_UNSET"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			dec := EvaluateExit(c.rep, c.opt)
			if dec.CanExit {
				t.Fatalf("CanExit = true, want blocked: %+v", dec)
			}
			if !contains(dec.Reason, c.want) {
				t.Fatalf("reason = %q, want %q", dec.Reason, c.want)
			}
		})
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
