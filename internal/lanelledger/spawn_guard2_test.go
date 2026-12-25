package lanelledger

import "testing"

func TestGuard2NoExtWindow(t *testing.T) {
	// age <180s no external: UNKNOWN pending, never FAIL
	v := JudgeNoExtWindow([]NoExtSample{{AgeSeconds: 60}}, 180)
	if v.Verdict != "UNKNOWN" || v.Pending != 1 {
		t.Fatalf("young noext: %+v", v)
	}
	// age >=180s no external: FAIL
	v = JudgeNoExtWindow([]NoExtSample{{AgeSeconds: 200}}, 180)
	if v.Verdict != "FAIL" || v.Failed != 1 {
		t.Fatalf("old noext: %+v", v)
	}
	// all external: PASS; empty: UNKNOWN no denominator
	if v = JudgeNoExtWindow([]NoExtSample{{HasExternal: true, AgeSeconds: 10}}, 180); v.Verdict != "PASS" {
		t.Fatalf("external: %+v", v)
	}
	if v = JudgeNoExtWindow(nil, 180); v.Verdict != "UNKNOWN" {
		t.Fatalf("empty: %+v", v)
	}
}

func TestGuard2PoisonAndCheckout(t *testing.T) {
	// poison switch true row: skip then success = PASS; skip then terminal = FAIL; no skip = UNKNOWN
	if v := JudgePoisonSwitch(PoisonEvidence{Skips: 2, SuccessAfterSkip: 1}); v.Verdict != "PASS" {
		t.Fatalf("poison pass: %+v", v)
	}
	if v := JudgePoisonSwitch(PoisonEvidence{Skips: 1, TerminalAfterSkip: 1}); v.Verdict != "FAIL" {
		t.Fatalf("poison fail: %+v", v)
	}
	if v := JudgePoisonSwitch(PoisonEvidence{}); v.Verdict != "UNKNOWN" {
		t.Fatalf("poison unknown: %+v", v)
	}
	// checkout heal: healed = PASS; quarantined without heal = FAIL; none = UNKNOWN
	if v := JudgeCheckoutHeal(CheckoutEvidence{Healed: 1}); v.Verdict != "PASS" {
		t.Fatalf("heal pass: %+v", v)
	}
	if v := JudgeCheckoutHeal(CheckoutEvidence{Quarantined: 1}); v.Verdict != "FAIL" {
		t.Fatalf("heal fail: %+v", v)
	}
	if v := JudgeCheckoutHeal(CheckoutEvidence{}); v.Verdict != "UNKNOWN" {
		t.Fatalf("heal unknown: %+v", v)
	}
}

func TestGuard2MergeNeverUpgrades(t *testing.T) {
	pass := SpawnGuard{Known: true, Verdict: "PASS"}
	ev := GuardEvidence{NoExt: JudgeNoExtWindow([]NoExtSample{{AgeSeconds: 999}}, 180)}
	if g := ApplyGuardEvidence(pass, ev); g.Verdict != "FAIL" {
		t.Fatalf("downgrade to FAIL: %+v", g)
	}
	ev = GuardEvidence{Poison: JudgePoisonSwitch(PoisonEvidence{})}
	if g := ApplyGuardEvidence(pass, ev); g.Verdict != "UNKNOWN" {
		t.Fatalf("downgrade to UNKNOWN: %+v", g)
	}
	unk := SpawnGuard{Verdict: "UNKNOWN"}
	ev = GuardEvidence{Checkout: JudgeCheckoutHeal(CheckoutEvidence{Healed: 3})}
	if g := ApplyGuardEvidence(unk, ev); g.Verdict != "UNKNOWN" {
		t.Fatalf("never upgrade: %+v", g)
	}
}
