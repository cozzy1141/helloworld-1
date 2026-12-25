package lanelledger

import "testing"

const noextBaseMS = int64(1_700_000_000_000)

func TestNoExtLandingWindow(t *testing.T) {
	// landed inside 180s window: PASS with latency handle
	v := JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s1", DispatchedAtMS: noextBaseMS, ExternalID: "ext1", ExternalAtMS: noextBaseMS + 30_000},
	}, noextBaseMS+60_000, 180)
	if v.Verdict != "PASS" || v.Landed != 1 || v.MaxLatencyMS == nil || *v.MaxLatencyMS != 30_000 {
		t.Fatalf("landed in window: %+v", v)
	}
	// no external, age <180s: UNKNOWN pending, never FAIL (70s false-kill lesson)
	v = JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s2", DispatchedAtMS: noextBaseMS},
	}, noextBaseMS+179_000, 180)
	if v.Verdict != "UNKNOWN" || v.Pending != 1 || len(v.PendingIDs) != 1 {
		t.Fatalf("young noext pending: %+v", v)
	}
	// no external, age exactly 180s: FAIL with session handle
	v = JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s3", DispatchedAtMS: noextBaseMS},
	}, noextBaseMS+180_000, 180)
	if v.Verdict != "FAIL" || v.NoExt != 1 || len(v.FailedIDs) != 1 || v.FailedIDs[0] != "s3" {
		t.Fatalf("noext at window: %+v", v)
	}
	// external landed but at/after 180s: late landing FAIL, not PASS
	v = JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s4", DispatchedAtMS: noextBaseMS, ExternalID: "ext4", ExternalAtMS: noextBaseMS + 240_000},
	}, noextBaseMS+300_000, 180)
	if v.Verdict != "FAIL" || v.Late != 1 {
		t.Fatalf("late landing: %+v", v)
	}
	// external present, landing time unknown: cannot prove window, UNKNOWN
	v = JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s5", DispatchedAtMS: noextBaseMS, ExternalID: "ext5"},
	}, noextBaseMS+300_000, 180)
	if v.Verdict != "UNKNOWN" || v.Unknown != 1 {
		t.Fatalf("external no landing time: %+v", v)
	}
	// missing dispatch time / clock skew / no clock / empty: UNKNOWN, never 0/PASS
	if v = JudgeNoExtLanding([]NoExtLandingSample{{LaneID: "s6"}}, noextBaseMS, 180); v.Verdict != "UNKNOWN" {
		t.Fatalf("no dispatch time: %+v", v)
	}
	if v = JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s7", DispatchedAtMS: noextBaseMS + 10_000},
	}, noextBaseMS, 180); v.Verdict != "UNKNOWN" {
		t.Fatalf("clock skew: %+v", v)
	}
	if v = JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s8", DispatchedAtMS: noextBaseMS},
	}, 0, 180); v.Verdict != "UNKNOWN" {
		t.Fatalf("no clock: %+v", v)
	}
	if v = JudgeNoExtLanding(nil, noextBaseMS, 180); v.Verdict != "UNKNOWN" || v.Known {
		t.Fatalf("empty denominator: %+v", v)
	}
	// definite FAIL is not masked by an unknown sample
	v = JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s9", DispatchedAtMS: noextBaseMS},
		{LaneID: "s10"},
	}, noextBaseMS+200_000, 180)
	if v.Verdict != "FAIL" || v.NoExt != 1 || v.Unknown != 1 {
		t.Fatalf("fail not masked: %+v", v)
	}
	// default window applies when <=0
	v = JudgeNoExtLanding([]NoExtLandingSample{
		{LaneID: "s11", DispatchedAtMS: noextBaseMS},
	}, noextBaseMS+181_000, 0)
	if v.Verdict != "FAIL" || v.WindowSeconds != DefaultNoExtWindowSeconds {
		t.Fatalf("default window: %+v", v)
	}
	// guard conversion only carries verdict/counts
	j := v.Judge()
	if j.Verdict != "FAIL" || j.Failed != 1 {
		t.Fatalf("judge conversion: %+v", j)
	}
}
