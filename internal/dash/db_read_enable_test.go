package dash

import (
	"testing"
	"time"
)

func TestDashDBReadCutoverDefaultOff(t *testing.T) {
	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	if enabled, reason := DashDBReadCutoverStatus(false, now); enabled || reason != "default_off" {
		t.Fatalf("default status = (%v,%q), want (false,default_off)", enabled, reason)
	}
}

func TestDashDBReadCutoverRequiresShadowWindow(t *testing.T) {
	t.Setenv(DashDBReadEnableEnv, "")
	t.Setenv(DashDBReadDisabledEnv, "")
	before := time.Date(2026, 12, 27, 23, 59, 59, 0, time.UTC)
	if enabled, reason := DashDBReadCutoverStatus(true, before); enabled || reason != "shadow_window_until_2026-12-28" {
		t.Fatalf("before window = (%v,%q)", enabled, reason)
	}
	after := time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)
	if enabled, reason := DashDBReadCutoverStatus(true, after); !enabled || reason != "enabled" {
		t.Fatalf("after window = (%v,%q)", enabled, reason)
	}
}

func TestDashDBReadCutoverEnvAndRollback(t *testing.T) {
	now := time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC)
	t.Setenv(DashDBReadEnableEnv, "1")
	t.Setenv(DashDBReadDisabledEnv, "")
	if enabled, reason := DashDBReadCutoverStatus(false, now); !enabled || reason != "enabled" {
		t.Fatalf("env enable = (%v,%q)", enabled, reason)
	}
	t.Setenv(DashDBReadDisabledEnv, "true")
	if enabled, reason := DashDBReadCutoverStatus(true, now); enabled || reason != "rollback_disabled" {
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
