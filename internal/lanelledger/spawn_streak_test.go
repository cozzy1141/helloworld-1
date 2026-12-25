package lanelledger

import "testing"

func streakSamples(startMS int64, n int, cancelledAt map[int]bool) []SpawnCanarySample {
	out := make([]SpawnCanarySample, 0, n)
	for i := 0; i < n; i++ {
		out = append(out, SpawnCanarySample{
			LaneID:         string(rune('a'+i%26)) + string(rune('0'+i/26)),
			StartedAtMS:    startMS + int64(i)*1000,
			HasExternal:    !cancelledAt[i],
			SpawnCancelled: cancelledAt[i],
		})
	}
	return out
}

func TestStreakEpochIsolation(t *testing.T) {
	// 25 good pre-epoch + cancelled pre-epoch must not inflate or reset:
	// only 5 post-epoch good => UNKNOWN (起算中), streak=5.
	samples := streakSamples(1000, 25, map[int]bool{24: true})
	samples = append(samples, streakSamples(100000, 5, nil)...)
	v := JudgeZeroCancelledStreak(samples, 100000, 20)
	if v.Verdict != "UNKNOWN" || v.Streak == nil || *v.Streak != 5 || v.ExcludedPreEpoch != 25 {
		t.Fatalf("epoch isolation: %+v", v)
	}
	if v.StreakStartMS == nil || *v.StreakStartMS != 100000 {
		t.Fatalf("streak start: %+v", v)
	}
}

func TestStreakPassAndReset(t *testing.T) {
	v := JudgeZeroCancelledStreak(streakSamples(100000, 20, nil), 100000, 20)
	if v.Verdict != "PASS" || v.Streak == nil || *v.Streak != 20 {
		t.Fatalf("pass: %+v", v)
	}
	// Cancelled at position 19 of 25 mature post-epoch: streak restarts,
	// mature>=target but streak<target => FAIL with reset handle.
	v = JudgeZeroCancelledStreak(streakSamples(100000, 25, map[int]bool{19: true}), 100000, 20)
	if v.Verdict != "FAIL" || v.Streak == nil || *v.Streak != 5 || v.ResetAtMS == nil || *v.ResetAtMS != 119000 || v.ResetLaneID == "" {
		t.Fatalf("reset fail: %+v", v)
	}
	// Cancelled then 20 good recovers to PASS.
	v = JudgeZeroCancelledStreak(streakSamples(100000, 21, map[int]bool{0: true}), 100000, 20)
	if v.Verdict != "PASS" || *v.Streak != 20 {
		t.Fatalf("recover: %+v", v)
	}
}

func TestStreakUnknownCases(t *testing.T) {
	// No epoch => no start point, UNKNOWN, streak nil (never 0).
	v := JudgeZeroCancelledStreak(streakSamples(100000, 20, nil), 0, 20)
	if v.Verdict != "UNKNOWN" || v.Streak != nil || v.Known {
		t.Fatalf("no epoch: %+v", v)
	}
	// No post-epoch samples => UNKNOWN nil.
	v = JudgeZeroCancelledStreak(streakSamples(1000, 20, nil), 100000, 20)
	if v.Verdict != "UNKNOWN" || v.Streak != nil {
		t.Fatalf("empty post-epoch: %+v", v)
	}
	// Pending tail is a barrier: 20 good then pending cannot PASS.
	samples := streakSamples(100000, 20, nil)
	samples = append(samples, SpawnCanarySample{LaneID: "pend", StartedAtMS: 200000, Pending: true})
	v = JudgeZeroCancelledStreak(samples, 100000, 20)
	if v.Verdict != "UNKNOWN" || v.PendingBarrier != 1 {
		t.Fatalf("pending barrier: %+v", v)
	}
	// Unorderable sample => UNKNOWN.
	samples = append(streakSamples(100000, 20, nil), SpawnCanarySample{LaneID: "nostart"})
	v = JudgeZeroCancelledStreak(samples, 100000, 20)
	if v.Verdict != "UNKNOWN" || v.ExcludedNoStart != 1 {
		t.Fatalf("no start: %+v", v)
	}
}

func TestApplyStreakVerdictDowngradeOnly(t *testing.T) {
	pass := SpawnGuard{Verdict: "PASS"}
	fail := JudgeZeroCancelledStreak(streakSamples(100000, 25, map[int]bool{19: true}), 100000, 20)
	if got := ApplyStreakVerdict(pass, fail); got.Verdict != "FAIL" {
		t.Fatalf("downgrade fail: %+v", got)
	}
	unknown := JudgeZeroCancelledStreak(nil, 100000, 20)
	if got := ApplyStreakVerdict(pass, unknown); got.Verdict != "UNKNOWN" {
		t.Fatalf("downgrade unknown: %+v", got)
	}
	if got := ApplyStreakVerdict(SpawnGuard{Verdict: "FAIL"}, JudgeZeroCancelledStreak(streakSamples(100000, 20, nil), 100000, 20)); got.Verdict != "FAIL" {
		t.Fatalf("never upgrade: %+v", got)
	}
	if got := ApplyStreakVerdict(pass, StreakVerdict{}); got.Verdict != "PASS" {
		t.Fatalf("empty ignored: %+v", got)
	}
}
