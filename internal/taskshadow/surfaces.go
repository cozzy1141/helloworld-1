package taskshadow

import (
	"fmt"
	"strings"
	"time"
)

// RequiredShadowSurfaces are the shadow surfaces that must each reach a
// promoted/deleted verdict before the shadow layer may exit (bridge-tdd-4).
var RequiredShadowSurfaces = []string{"caller", "instabox", "trunk", "laneqshadow"}

// SurfaceExit is one shadow surface's exit evidence. Missing evidence is a
// blocker, never a zero-value pass.
type SurfaceExit struct {
	Name       string
	Verdict    string // promoted | deleted | shadow
	Owner      string
	TrueRow    string
	Samples    int
	Threshold  int
	FalseBlock int
	Deadline   time.Time
}

// JudgeSurfacesExit is pure; now must be supplied. Promoted surfaces need
// samples>=threshold>=1, zero false blocks and a true-row handle; deleted
// surfaces are exempt from sample/true-row evidence (exit by deletion).
func JudgeSurfacesExit(entries []SurfaceExit, now time.Time) (bool, []string) {
	var blockers []string
	if now.IsZero() {
		blockers = append(blockers, "now_unset")
	}
	byName := map[string]SurfaceExit{}
	for _, e := range entries {
		name := strings.TrimSpace(e.Name)
		if _, dup := byName[name]; dup {
			blockers = append(blockers, name+":duplicate")
			continue
		}
		byName[name] = e
	}
	required := map[string]bool{}
	for _, name := range RequiredShadowSurfaces {
		required[name] = true
		e, ok := byName[name]
		if !ok {
			blockers = append(blockers, name+":missing")
			continue
		}
		if strings.TrimSpace(e.Owner) == "" {
			blockers = append(blockers, name+":owner_unset")
		}
		if e.Deadline.IsZero() {
			blockers = append(blockers, name+":deadline_unset")
		}
		switch e.Verdict {
		case "deleted":
		case "promoted":
			if e.Threshold < 1 {
				blockers = append(blockers, fmt.Sprintf("%s:threshold=%d", name, e.Threshold))
			} else if e.Samples < e.Threshold {
				blockers = append(blockers, fmt.Sprintf("%s:samples=%d<%d", name, e.Samples, e.Threshold))
			}
			if e.FalseBlock != 0 {
				blockers = append(blockers, fmt.Sprintf("%s:false_block=%d", name, e.FalseBlock))
			}
			if strings.TrimSpace(e.TrueRow) == "" {
				blockers = append(blockers, name+":true_row_missing")
			}
		default:
			blockers = append(blockers, name+":verdict="+e.Verdict)
		}
	}
	for _, e := range entries {
		if name := strings.TrimSpace(e.Name); !required[name] {
			blockers = append(blockers, name+":unknown_surface")
		}
	}
	return len(blockers) == 0, blockers
}

// ShadowExitAuditLine is the L3 true-row keyword line for the exit verdict.
func ShadowExitAuditLine(ok bool, blockers []string) string {
	return fmt.Sprintf("shadow_exit_ok=%v blockers=%s", ok, strings.Join(blockers, ","))
}
