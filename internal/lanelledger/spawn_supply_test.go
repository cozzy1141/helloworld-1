package lanelledger

import "testing"

func snap(at int64, agents, frames int) SupplySnapshot {
	return SupplySnapshot{AtMS: at, Agents: agents, Frames: frames, Known: true}
}

func TestSupplyRecovery(t *testing.T) {
	// no samples / unknown: UNKNOWN, never PASS/0
	if v := JudgeSupplyRecovery(nil, 300); v.Verdict != "UNKNOWN" {
		t.Fatalf("empty=%+v", v)
	}
	if v := JudgeSupplyRecovery([]SupplySnapshot{{AtMS: 0}}, 300); v.Verdict != "UNKNOWN" {
		t.Fatalf("unknown=%+v", v)
	}
	// still zero: FAIL (no denominator for true rows)
	if v := JudgeSupplyRecovery([]SupplySnapshot{snap(0, 0, 0), snap(600_000, 0, 0)}, 300); v.Verdict != "FAIL" {
		t.Fatalf("zero=%+v", v)
	}
	// single blip then zero: flapping FAIL, not recovery
	if v := JudgeSupplyRecovery([]SupplySnapshot{snap(0, 0, 0), snap(60_000, 2, 10), snap(120_000, 0, 0)}, 300); v.Verdict != "FAIL" || v.Flaps == 0 {
		t.Fatalf("blip=%+v", v)
	}
	// recovered but sustain window not met: UNKNOWN pending
	if v := JudgeSupplyRecovery([]SupplySnapshot{snap(0, 0, 0), snap(60_000, 2, 10), snap(120_000, 2, 20)}, 300); v.Verdict != "UNKNOWN" || v.Pending == 0 {
		t.Fatalf("young=%+v", v)
	}
	// agents>0 but frames=0 sustained: not recovered
	if v := JudgeSupplyRecovery([]SupplySnapshot{snap(0, 2, 0), snap(400_000, 2, 0)}, 300); v.Verdict == "PASS" {
		t.Fatalf("frames0=%+v", v)
	}
	// sustained agents+frames >= window, >=2 snapshots: PASS
	v := JudgeSupplyRecovery([]SupplySnapshot{snap(0, 0, 0), snap(60_000, 2, 10), snap(400_000, 3, 50)}, 300)
	if v.Verdict != "PASS" || v.SustainedSeconds < 300 {
		t.Fatalf("pass=%+v", v)
	}
	// dip inside tail resets sustain: UNKNOWN/FAIL not PASS
	if v := JudgeSupplyRecovery([]SupplySnapshot{snap(0, 2, 10), snap(200_000, 0, 0), snap(400_000, 2, 10)}, 300); v.Verdict == "PASS" {
		t.Fatalf("dip=%+v", v)
	}
	// apply only downgrades
	g := ApplySupplyEvidence(SpawnGuard{Verdict: "PASS"}, JudgeSupplyRecovery(nil, 300))
	if g.Verdict != "UNKNOWN" {
		t.Fatalf("downgrade=%+v", g)
	}
	g = ApplySupplyEvidence(SpawnGuard{Verdict: "FAIL"}, v)
	if g.Verdict != "FAIL" {
		t.Fatalf("no upgrade=%+v", g)
	}
}
