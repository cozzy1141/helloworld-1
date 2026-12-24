package dash

import "testing"

func TestDashDBReadCutoverDefaultOff(t *testing.T) {
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	if enabled, reason := DashDBReadCutoverStatus(false); enabled || reason != "default_off" {
		t.Fatalf("default status = (%v,%q), want (false,default_off)", enabled, reason)
	}
}

// The hard review-date gate is abolished: the switch arms on any calendar
// date, and DASH_DB_READ_NOW_DATE (past, future, or malformed) has no
// effect. Applied still requires the continuous-evidence gate.
func TestDashDBReadCutoverHasNoDateGate(t *testing.T) {
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	for _, fake := range []string{"2026-12-21", "2026-12-28", "2030-01-01", "not-a-date", ""} {
		t.Setenv("DASH_DB_READ_NOW_DATE", fake)
		if enabled, reason := DashDBReadCutoverStatus(true); !enabled || reason != "enabled" {
			t.Fatalf("DASH_DB_READ_NOW_DATE=%q status=(%v,%q), want (true,enabled)", fake, enabled, reason)
		}
	}
}

func TestDashDBReadCutoverEnvAndRollback(t *testing.T) {
	t.Setenv(DashDBReadEnableEnv, "1")
	t.Setenv(DashDBReadDisabledEnv, "")
	if enabled, reason := DashDBReadCutoverStatus(false); !enabled || reason != "enabled" {
		t.Fatalf("env enable = (%v,%q)", enabled, reason)
	}
	t.Setenv(DashDBReadDisabledEnv, "true")
	if enabled, reason := DashDBReadCutoverStatus(true); enabled || reason != "rollback_disabled" {
		t.Fatalf("rollback = (%v,%q)", enabled, reason)
	}
}

func TestUnifiedDashDomainsNeedExplicitReadSwitch(t *testing.T) {
	t.Setenv("BRIDGE_DB_READ", "")
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	c := &Collector{cfg: Config{BridgeDBPath: "/tmp/ignored-bridge.db", LegacySQLiteReads: true}}
	for _, domain := range []string{"components", "leases", "sessions", "events"} {
		if c.unifiedEnabled(domain) {
			t.Fatalf("bare BridgeDBPath enabled %s without explicit switch", domain)
		}
	}
	if !c.unifiedEnabled("lane_queue") {
		t.Fatal("lane_queue path-only compatibility should remain enabled")
	}
}
