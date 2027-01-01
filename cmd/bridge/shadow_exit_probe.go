package main

import (
	"fmt"
	"time"

	"github.com/stickland1101/bridge/internal/taskshadow"
)

// shadowSurfaceSeed registers the bridge-tdd-4 shadow surfaces for the
// exit judge. Verdicts stay "shadow" with zero samples until each surface
// is adjudicated promoted/deleted with evidence; the probe must block,
// never pass, while adjudication is outstanding (deadline 2027-01-03).
func shadowSurfaceSeed() []taskshadow.SurfaceExit {
	deadline := time.Date(2027, 1, 3, 23, 59, 0, 0, time.UTC)
	entries := make([]taskshadow.SurfaceExit, 0, len(taskshadow.RequiredShadowSurfaces))
	for _, name := range taskshadow.RequiredShadowSurfaces {
		entries = append(entries, taskshadow.SurfaceExit{
			Name: name, Verdict: "shadow", Owner: "7c3a8578",
			Samples: 0, Threshold: 20, Deadline: deadline,
		})
	}
	return entries
}

// shadowExitProbeReport is the production entry for the shadow exit gate:
// `bridge flag-audit shadow-exit-probe` prints the machine-readable verdict.
func shadowExitProbeReport(now time.Time) string {
	seed := shadowSurfaceSeed()
	ok, line := shadowSurfacesExit(seed, now)
	return fmt.Sprintf("shadow-exit-probe surfaces=%d samples=0/20 deadline=2027-01-03 %s ok=%v",
		len(seed), line, ok)
}
