package lanelledger

import (
	"context"
	"testing"
)

func TestSupplyWireMaterialize(t *testing.T) {
	l, _ := testLedger(t)
	ctx := context.Background()
	// No env/injection: UNKNOWN known=0, never PASS/0%.
	v, err := l.MaterializeSpawnSupply(ctx, nil, nil, 1000)
	if err != nil || v.Verdict != "UNKNOWN" || v.Known {
		t.Fatalf("unknown: %+v err=%v", v, err)
	}
	latest, err := l.LatestSpawnSupply(ctx)
	if err != nil || latest.Verdict != "UNKNOWN" || latest.Known {
		t.Fatalf("latest unknown: %+v err=%v", latest, err)
	}
	// Sustained recovery across ticks.
	a, f := 2, 10
	if v, err = l.MaterializeSpawnSupply(ctx, &a, &f, 2000); err != nil || v.Verdict != "UNKNOWN" {
		t.Fatalf("young: %+v err=%v", v, err)
	}
	if v, err = l.MaterializeSpawnSupply(ctx, &a, &f, 2000+301000); err != nil || v.Verdict != "PASS" || !v.Known {
		t.Fatalf("pass: %+v err=%v", v, err)
	}
	// Fall to zero: flapping FAIL.
	z := 0
	if v, err = l.MaterializeSpawnSupply(ctx, &z, &z, 400000); err != nil || v.Verdict != "FAIL" || v.Flaps != 1 {
		t.Fatalf("flap: %+v err=%v", v, err)
	}
	latest, err = l.LatestSpawnSupply(ctx)
	if err != nil || latest.Verdict != "FAIL" || !latest.Known {
		t.Fatalf("latest fail: %+v err=%v", latest, err)
	}
}
