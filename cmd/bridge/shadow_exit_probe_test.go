package main

import (
	"strings"
	"testing"
	"time"
)

// S2 wiring: flag-audit shadow-exit-probe feeds the registered surfaces
// into the tdd-4 exit judge; unadjudicated surfaces must block, never pass.
func TestShadowExitProbeReportBlocksUnadjudicated(t *testing.T) {
	now := time.Date(2027, 1, 1, 16, 30, 0, 0, time.UTC)
	line := shadowExitProbeReport(now)
	for _, want := range []string{
		"shadow-exit-probe", "shadow_exit_ok=false",
		"caller:verdict=shadow", "instabox:verdict=shadow",
		"trunk:verdict=shadow", "laneqshadow:verdict=shadow",
		"samples=0/20", "deadline=2027-01-03",
	} {
		if !strings.Contains(line, want) {
			t.Fatalf("line %q missing %q", line, want)
		}
	}
}

func TestShadowExitProbeSeedCoversRequiredSurfaces(t *testing.T) {
	seed := shadowSurfaceSeed()
	if len(seed) != 4 {
		t.Fatalf("seed=%d want 4", len(seed))
	}
	for _, e := range seed {
		if e.Owner == "" || e.Deadline.IsZero() || e.Threshold != 20 {
			t.Fatalf("seed entry incomplete: %+v", e)
		}
	}
}
