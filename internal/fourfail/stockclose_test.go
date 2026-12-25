package fourfail

import "testing"

func TestStockCloseout(t *testing.T) {
	items := []StockItem{
		{ID: "a", Class: SilentLength, AgeHours: 100, HasSuccessor: true, EvidenceKnown: true},
		{ID: "b", Class: FalseDone, AgeHours: 100, HasSuccessor: false, EvidenceKnown: true},
		{ID: "c", Class: StreamDrop, AgeHours: 1, HasSuccessor: false, EvidenceKnown: true},
		{ID: "d", Class: SpawnNoExt, AgeHours: 100, HasSuccessor: false, EvidenceKnown: false},
		{ID: "e", Class: Class("bogus"), AgeHours: 100, EvidenceKnown: true},
	}
	r := JudgeStockCloseout(items, 72)
	if r.Verdict != Fail {
		t.Fatalf("overall=%s want FAIL (successor needed, FAIL>UNKNOWN)", r.Verdict)
	}
	want := map[string]StockAction{"a": StockClose, "b": StockSuccessor, "c": StockKeep, "d": StockUnknown, "e": StockUnknown}
	for _, d := range r.Decisions {
		if want[d.ID] != d.Action {
			t.Fatalf("%s action=%s want %s", d.ID, d.Action, want[d.ID])
		}
	}
	if r.Counts[StockClose] != 1 || r.Counts[StockSuccessor] != 1 {
		t.Fatalf("counts=%v", r.Counts)
	}
	// empty stock: UNKNOWN no denominator, never PASS
	if JudgeStockCloseout(nil, 72).Verdict != Unknown {
		t.Fatal("empty stock must be UNKNOWN")
	}
	// all closed/keep with evidence: PASS
	r2 := JudgeStockCloseout([]StockItem{{ID: "x", Class: SpawnNoExt, AgeHours: 100, HasSuccessor: true, EvidenceKnown: true}}, 72)
	if r2.Verdict != Pass {
		t.Fatalf("all-close verdict=%s want PASS", r2.Verdict)
	}
	// successor needed: FAIL (stock not closed out)
	r3 := JudgeStockCloseout([]StockItem{{ID: "y", Class: FalseDone, AgeHours: 100, EvidenceKnown: true}}, 72)
	if r3.Verdict != Fail {
		t.Fatalf("successor-needed verdict=%s want FAIL", r3.Verdict)
	}
}
