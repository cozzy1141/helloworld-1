package taskshadow

import (
	"fmt"
	"strings"
	"time"
)

// ShadowMaxWindow is the hard lifetime cap of a shadow surface.  A shadow is a
// temporary reconciliation artifact: its cutover and delete dates must both be
// inside this window, and the owner must be named.  Shadow is never a
// permanent second source of truth.
const ShadowMaxWindow = 24 * time.Hour

// ExitOptions are the non-diff inputs of the exit decision.
type ExitOptions struct {
	Now        time.Time
	CutoverAt  time.Time
	DeleteAt   time.Time
	Owner      string
	DualWrite  bool
	ExtraBlock []string
}

// ExitDecision is the machine-checkable shadow exit.  CanExit is true only
// when the diff has no DIFF/UNKNOWN/STALE row, no dual write was seen, the
// owner is named, and both dates are inside the 24h window.
type ExitDecision struct {
	CanExit   bool     `json:"can_exit"`
	Reason    string   `json:"reason"`
	Blockers  []string `json:"blockers,omitempty"`
	Owner     string   `json:"owner"`
	DecidedAt int64    `json:"decided_at"`
	CutoverAt int64    `json:"cutover_at"`
	DeleteAt  int64    `json:"delete_at"`
}

// EvaluateExit is pure: it never reads the clock.  Now must be supplied.
func EvaluateExit(rep Report, opts ExitOptions) ExitDecision {
	dec := ExitDecision{
		Owner:     strings.TrimSpace(opts.Owner),
		DecidedAt: unixMilli(opts.Now),
		CutoverAt: unixMilli(opts.CutoverAt),
		DeleteAt:  unixMilli(opts.DeleteAt),
	}
	var blockers []string
	if opts.Now.IsZero() {
		blockers = append(blockers, "NOW_UNSET")
	}
	if n := rep.StateMismatch + rep.OnlyInPlan + rep.OnlyInDB; n > 0 {
		blockers = append(blockers, fmt.Sprintf("DIFF:%d", n))
	}
	if rep.Unknown > 0 {
		blockers = append(blockers, fmt.Sprintf("UNKNOWN:%d", rep.Unknown))
	}
	if rep.Stale > 0 {
		blockers = append(blockers, fmt.Sprintf("STALE:%d", rep.Stale))
	}
	if opts.DualWrite {
		blockers = append(blockers, "DUAL_WRITE")
	}
	if dec.Owner == "" {
		blockers = append(blockers, "OWNER_UNSET")
	}
	if !opts.Now.IsZero() {
		if opts.CutoverAt.IsZero() || !opts.CutoverAt.After(opts.Now) || opts.CutoverAt.Sub(opts.Now) > ShadowMaxWindow {
			blockers = append(blockers, "CUTOVER_WINDOW")
		}
		if opts.DeleteAt.IsZero() || !opts.DeleteAt.After(opts.Now) || opts.DeleteAt.Sub(opts.Now) > ShadowMaxWindow {
			blockers = append(blockers, "DELETE_WINDOW")
		}
		if !opts.CutoverAt.IsZero() && !opts.DeleteAt.IsZero() && opts.DeleteAt.Before(opts.CutoverAt) {
			blockers = append(blockers, "DELETE_BEFORE_CUTOVER")
		}
	}
	blockers = append(blockers, opts.ExtraBlock...)
	dec.Blockers = blockers
	dec.Reason = strings.Join(blockers, " ")
	dec.CanExit = len(blockers) == 0
	return dec
}

func unixMilli(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}
