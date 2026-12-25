package lanelledger

import "testing"

func TestFakeTrueRowIntercept(t *testing.T) {
	zero, one := 0, 1
	rate0 := 0.0
	pass := SpawnGuard{Known: true, Verdict: "PASS", CancelledRate: &rate0}
	if v := JudgeFakeTrueRow(pass, &zero); v.Verdict != "FAIL" {
		t.Fatalf("agents=0 PASS must be fake FAIL: %+v", v)
	}
	if g := ApplyFakeTrueRowGuard(pass, &zero); g.Verdict != "FAIL" {
		t.Fatalf("apply must downgrade to FAIL: %+v", g)
	}
	unk := SpawnGuard{Verdict: "UNKNOWN", CancelledRate: &rate0}
	if v := JudgeFakeTrueRow(unk, &zero); v.Verdict != "FAIL" {
		t.Fatalf("agents=0 rate 0%% must be fake FAIL: %+v", v)
	}
	honest := SpawnGuard{Verdict: "UNKNOWN"}
	if v := JudgeFakeTrueRow(honest, &zero); v.Verdict != "UNKNOWN" {
		t.Fatalf("honest UNKNOWN stays UNKNOWN: %+v", v)
	}
	if v := JudgeFakeTrueRow(pass, &one); v.Verdict != "PASS" {
		t.Fatalf("agents>0 PASS stays PASS: %+v", v)
	}
	if v := JudgeFakeTrueRow(pass, nil); v.Verdict != "UNKNOWN" {
		t.Fatalf("agents unknown PASS downgrades UNKNOWN: %+v", v)
	}
	noDenom := SpawnGuard{Known: false, Verdict: "PASS"}
	if v := JudgeFakeTrueRow(noDenom, &one); v.Verdict != "FAIL" {
		t.Fatalf("PASS without known denominator is fake: %+v", v)
	}
}
