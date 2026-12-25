package main

import "testing"

// Probe transient exhausted terminal must carry requeue+classification so
// successor dispatch can resume it, like deploy-window. Permanent codes must not.
func TestMigrationExhaustedRequeueProbeTransient(t *testing.T) {
	rq, class := migrationExhaustedRequeue("repo_probe_transient", true)
	if !rq || class != "repo-probe-transient" {
		t.Fatalf("probe transient: rq=%v class=%q want true/repo-probe-transient", rq, class)
	}
	for _, tc := range []struct {
		code      string
		transient bool
	}{
		{"repo_probe_transient", false},
		{"repo_not_allowed", true},
		{"budget_exhausted", true},
		{"", true},
	} {
		if rq, class := migrationExhaustedRequeue(tc.code, tc.transient); rq || class != "" {
			t.Fatalf("%s transient=%v: rq=%v class=%q want false/empty", tc.code, tc.transient, rq, class)
		}
	}
}
