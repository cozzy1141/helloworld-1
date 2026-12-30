package main

import (
	"strings"
	"testing"
)

// S1 happy: source==embedded -> ready_to_delete
// S2 boundary: source==override(old) -> keep_override
// S3 error: invalid source -> unknown, never delete
// S4 wiring: flag-audit spawn-probe report carries keywords
// S5 regression: ensure embedded spec ok, can_delete only ready
func TestSpawnProbeReport(t *testing.T) {
	out := spawnProbeReport()
	for _, want := range []string{
		"spawn-probe",
		"override_exit=ready_to_delete",
		"keep=keep_override",
		"unknown=unknown",
		"ensure=embedded_spec_ok",
		"can_delete=true",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("spawnProbeReport missing %q in %q", want, out)
		}
	}
}
