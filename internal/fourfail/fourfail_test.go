package fourfail

import "testing"

func ip(v int) *int { return &v }

func TestFourFailUnified(t *testing.T) {
	// all clean -> PASS
	v := Judge(Evidence{
		SilentLength: ClassEvidence{Observed: ip(20), Failures: ip(0)},
		FalseDone:    ClassEvidence{Observed: ip(20), Failures: ip(0)},
		StreamDrop:   ClassEvidence{Observed: ip(20), Failures: ip(0)},
		SpawnNoExt:   ClassEvidence{Observed: ip(20), Failures: ip(0)},
	})
	if v.Overall != Pass { t.Fatalf("want PASS got %s %+v", v.Overall, v) }
	// any failure -> FAIL naming class
	v = Judge(Evidence{
		SilentLength: ClassEvidence{Observed: ip(20), Failures: ip(1)},
		FalseDone:    ClassEvidence{Observed: ip(20), Failures: ip(0)},
		StreamDrop:   ClassEvidence{Observed: ip(20), Failures: ip(0)},
		SpawnNoExt:   ClassEvidence{Observed: ip(20), Failures: ip(0)},
	})
	if v.Overall != Fail || v.Classes[SilentLength].Verdict != Fail { t.Fatalf("want FAIL silent got %+v", v) }
	// missing data -> UNKNOWN not PASS, rate nil
	v = Judge(Evidence{SpawnNoExt: ClassEvidence{Observed: ip(20), Failures: ip(0)}})
	if v.Overall != Unknown { t.Fatalf("want UNKNOWN got %s", v.Overall) }
	if v.Classes[StreamDrop].Rate != nil { t.Fatalf("missing rate must be nil") }
	// zero observed -> UNKNOWN (no denominator)
	v = Judge(Evidence{
		SilentLength: ClassEvidence{Observed: ip(0), Failures: ip(0)},
		FalseDone:    ClassEvidence{Observed: ip(1), Failures: ip(0)},
		StreamDrop:   ClassEvidence{Observed: ip(1), Failures: ip(0)},
		SpawnNoExt:   ClassEvidence{Observed: ip(1), Failures: ip(0)},
	})
	if v.Overall != Unknown { t.Fatalf("zero observed want UNKNOWN got %s", v.Overall) }
	// failures>observed invalid -> UNKNOWN with reason
	v = Judge(Evidence{FalseDone: ClassEvidence{Observed: ip(1), Failures: ip(2)}})
	if v.Classes[FalseDone].Verdict != Unknown || v.Classes[FalseDone].Reason == "" { t.Fatalf("invalid want UNKNOWN+reason %+v", v.Classes[FalseDone]) }
}
