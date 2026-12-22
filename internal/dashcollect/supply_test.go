package dashcollect

import "testing"

func TestSupplyPolicyFromEnvEscapeHatch(t *testing.T) {
	t.Setenv("BRIDGE_SUPPLY_WATCH_DISABLED", "1")
	t.Setenv("BRIDGE_SUPPLY_STALE_HOLD_MS", "1234")
	pol := SupplyPolicyFromEnv()
	if !pol.StaleAlertDisabled {
		t.Fatal("BRIDGE_SUPPLY_WATCH_DISABLED=1 must disable the stale alert")
	}
	if pol.StaleHoldMS != 1234 {
		t.Fatalf("StaleHoldMS=%d want 1234", pol.StaleHoldMS)
	}
	t.Setenv("BRIDGE_SUPPLY_WATCH_DISABLED", "0")
	if SupplyPolicyFromEnv().StaleAlertDisabled {
		t.Fatal("BRIDGE_SUPPLY_WATCH_DISABLED=0 must keep the alert enabled")
	}
}
