package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMigrationSameCauseCountsAndAlertsAtThreshold(t *testing.T) {
	state := t.TempDir()
	t.Setenv("BRIDGE_STATE_DIR", state)
	t.Setenv("BRIDGE_MIGRATION_ALERT_WINDOW", "1m")
	t.Setenv("BRIDGE_MIGRATION_ALERT_THRESHOLD", "3")
	now := time.Unix(1700000000, 0)

	r1 := noteMigrationSameCauseAt("migration_exhausted", "budget exhausted", "colab-f", "trace-1", now)
	if r1.Alerted || r1.Count != 1 || r1.Cause != "migration_exhausted|colab-f" {
		t.Fatalf("first occurrence: %+v", r1)
	}
	// Same cause, different trace and changing reason details must accumulate.
	r2 := noteMigrationSameCauseAt("migration_exhausted", "budget exhausted lease=2", "colab-f", "trace-2", now.Add(5*time.Second))
	if r2.Alerted || r2.Count != 2 {
		t.Fatalf("second occurrence must not alert yet: %+v", r2)
	}
	r3 := noteMigrationSameCauseAt("migration_exhausted", "budget exhausted lease=3", "colab-f", "trace-3", now.Add(10*time.Second))
	if !r3.Alerted || r3.Count != 3 || r3.Threshold != 3 {
		t.Fatalf("third occurrence must alert: %+v", r3)
	}
	// Different backend/code is a separate cause.
	other := noteMigrationSameCauseAt("migration_exhausted", "budget exhausted", "colab-h", "trace-4", now.Add(11*time.Second))
	if other.Cause != "migration_exhausted|colab-h" || other.Count != 1 || other.Alerted {
		t.Fatalf("cause key must include backend: %+v", other)
	}
	otherCode := noteMigrationSameCauseAt("repo_probe_transient", "budget exhausted", "colab-f", "trace-5", now.Add(12*time.Second))
	if otherCode.Cause != "repo_probe_transient|colab-f" || otherCode.Count != 1 || otherCode.Alerted {
		t.Fatalf("cause key must include code: %+v", otherCode)
	}

	path := filepath.Join(state, "migration-alerts.json")
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("alert state perms: err=%v info=%v", err, fi)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var st migrationAlertState
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatal(err)
	}
	rec := st.Causes["migration_exhausted|colab-f"]
	if rec.Count != 3 || rec.Subject != "colab-f" || !rec.Alerted || rec.Trace != "trace-3" {
		t.Fatalf("persisted record: %+v", rec)
	}

	// Window expiry resets the counter (a new incident window).
	reset := noteMigrationSameCauseAt("migration_exhausted", "budget exhausted", "colab-f", "trace-6", now.Add(3*time.Minute))
	if reset.Count != 1 || reset.Alerted {
		t.Fatalf("expired window must reset: %+v", reset)
	}
}

func TestMigrationSameCauseKeyFallsBackToReasonSubject(t *testing.T) {
	key, subject := migrationSameCauseKey("migration_exhausted", "no_alternative_lease: colab-f, colab-h", "-")
	if subject != "colab-f" || key != "migration_exhausted|colab-f" {
		t.Fatalf("fallback key=%q subject=%q", key, subject)
	}
	key2, _ := migrationSameCauseKey("migration_exhausted", "no_alternative_lease: colab-f, colab-z", " ")
	if key2 != key {
		t.Fatalf("varying reason tail must share cause: %q vs %q", key2, key)
	}
}

func TestMigrationSameCauseAlertCanBeDisabled(t *testing.T) {
	state := t.TempDir()
	t.Setenv("BRIDGE_STATE_DIR", state)
	t.Setenv("BRIDGE_MIGRATION_ALERT_THRESHOLD", "off")
	now := time.Unix(1700000000, 0)
	res := noteMigrationSameCauseAt("migration_exhausted", "budget exhausted", "colab-f", "trace-1", now)
	if res.Count != 0 || res.Alerted {
		t.Fatalf("disabled alerting must be a no-op: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(state, "migration-alerts.json")); !os.IsNotExist(err) {
		t.Fatalf("disabled alerting must not write state: %v", err)
	}

	t.Setenv("BRIDGE_MIGRATION_ALERT_THRESHOLD", "2")
	t.Setenv("BRIDGE_MIGRATION_ALERT_WINDOW", "0")
	if res := noteMigrationSameCauseAt("migration_exhausted", "budget exhausted", "colab-f", "trace-2", now); res.Count != 0 {
		t.Fatalf("window=0 must disable alerting: %+v", res)
	}
}
