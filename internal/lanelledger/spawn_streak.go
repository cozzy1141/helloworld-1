package lanelledger

import (
	"fmt"
	"sort"
)

// Zero-cancelled streak epoch judge (§1.1): the consecutive-20 gate
// needs an explicit start point (deploy/enable epoch) so sessions from
// before the deploy switch window neither inflate the streak nor reset
// it, a spawn-cancelled session resets the run with a named handle, and
// a pending (immature) session is a barrier — its outcome is undecided,
// so no PASS may span it. Missing epoch/denominator is UNKNOWN with a
// nil streak, never 0.

type StreakVerdict struct {
	Known            bool   `json:"known"`
	Verdict          string `json:"verdict"` // PASS | FAIL | UNKNOWN
	Reason           string `json:"reason,omitempty"`
	Target           int    `json:"target"`
	EpochMS          int64  `json:"epoch_ms"`
	Streak           *int   `json:"streak,omitempty"`
	StreakStartMS    *int64 `json:"streak_start_ms,omitempty"`
	ResetLaneID      string `json:"reset_lane_id,omitempty"`
	ResetAtMS        *int64 `json:"reset_at_ms,omitempty"`
	MaturePostEpoch  int    `json:"mature_post_epoch"`
	ExcludedPreEpoch int    `json:"excluded_pre_epoch"`
	ExcludedNoStart  int    `json:"excluded_no_start"`
	PendingBarrier   int    `json:"pending_barrier"`
	EpochSource      string `json:"epoch_source,omitempty"`
	GeneratedAtMS    int64  `json:"generated_at_ms,omitempty"`
}

// JudgeZeroCancelledStreak counts the trailing run of mature,
// non-spawn-cancelled sessions started at or after epochMS.
// PASS: streak >= target. FAIL: at least target mature post-epoch
// sessions exist but a reset cut the run below target. Otherwise
// UNKNOWN (still counting from the epoch, pending barrier, or no
// denominator / no epoch).
func JudgeZeroCancelledStreak(samples []SpawnCanarySample, epochMS int64, target int) StreakVerdict {
	if target <= 0 {
		target = DefaultSpawnCanaryWindow
	}
	v := StreakVerdict{Verdict: "UNKNOWN", Target: target, EpochMS: epochMS}
	if epochMS <= 0 {
		v.Reason = "no streak epoch (deploy/enable start point unset)"
		return v
	}
	post := make([]SpawnCanarySample, 0, len(samples))
	for _, s := range samples {
		switch {
		case s.StartedAtMS <= 0:
			v.ExcludedNoStart++
		case s.StartedAtMS < epochMS:
			v.ExcludedPreEpoch++
		default:
			post = append(post, s)
		}
	}
	if v.ExcludedNoStart > 0 {
		v.Reason = fmt.Sprintf("unorderable sessions excluded_no_start=%d", v.ExcludedNoStart)
		return v
	}
	sort.Slice(post, func(i, j int) bool {
		if post[i].StartedAtMS != post[j].StartedAtMS {
			return post[i].StartedAtMS < post[j].StartedAtMS
		}
		return post[i].LaneID < post[j].LaneID
	})
	streak := 0
	var streakStart int64
	for _, s := range post {
		switch {
		case s.Pending || s.PendingExcluded:
			v.PendingBarrier++
			streak, streakStart = 0, 0
		case s.SpawnCancelled:
			v.MaturePostEpoch++
			streak, streakStart = 0, 0
			at := s.StartedAtMS
			v.ResetLaneID, v.ResetAtMS = s.LaneID, &at
		default:
			v.MaturePostEpoch++
			if streak == 0 {
				streakStart = s.StartedAtMS
			}
			streak++
		}
	}
	if v.MaturePostEpoch == 0 {
		v.Reason = "no mature post-epoch sessions (no denominator)"
		return v
	}
	v.Known = true
	v.Streak = &streak
	if streak > 0 {
		v.StreakStartMS = &streakStart
	}
	switch {
	case v.PendingBarrier > 0 && streak < target:
		v.Reason = fmt.Sprintf("pending barrier=%d streak=%d<%d", v.PendingBarrier, streak, target)
	case streak >= target:
		v.Verdict = "PASS"
		v.Reason = fmt.Sprintf("streak=%d>=%d since epoch", streak, target)
	case v.MaturePostEpoch >= target:
		v.Verdict = "FAIL"
		v.Reason = fmt.Sprintf("streak reset lane=%s streak=%d<%d mature=%d", v.ResetLaneID, streak, target, v.MaturePostEpoch)
	default:
		v.Reason = fmt.Sprintf("counting from epoch streak=%d<%d mature=%d", streak, target, v.MaturePostEpoch)
	}
	return v
}

// ApplyStreakVerdict downgrades a PASS guard on streak FAIL/UNKNOWN;
// never upgrades. Empty verdict is ignored (phase-1 callers).
func ApplyStreakVerdict(g SpawnGuard, v StreakVerdict) SpawnGuard {
	if v.Verdict == "" {
		return g
	}
	g.Reasons = append(g.Reasons, "streak: "+v.Verdict+" "+v.Reason)
	if g.Verdict != "PASS" {
		return g
	}
	switch v.Verdict {
	case "FAIL":
		g.Verdict = "FAIL"
	case "UNKNOWN":
		g.Verdict = "UNKNOWN"
	}
	return g
}
