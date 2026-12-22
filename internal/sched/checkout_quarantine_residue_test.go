package sched

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func loadCheckoutHealthCold(t *testing.T, health map[string]map[string]any) *ColabRuntimeState {
	t.Helper()
	dir := t.TempDir()
	healthPath := filepath.Join(dir, "colab-health.json")
	raw, err := json.Marshal(map[string]any{"version": 1, "backends": health})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(healthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return LoadColabRuntimeStateFrom(filepath.Join(dir, "colab-lease.json"),
		filepath.Join(dir, "control.json"), healthPath)
}

// Expired quarantine/cooldown residue must be cleaned on cold start/reload:
// old entries otherwise stay in colab-health.json forever, and a quarantine
// without a time anchor can never expire, locking the backend permanently.
func TestColdStartPrunesExpiredQuarantineAndCooldownResidue(t *testing.T) {
	now := time.Now()
	expired := now.Add(-2 * time.Hour)
	recent := now.Add(-5 * time.Minute)
	st := loadCheckoutHealthCold(t, map[string]map[string]any{
		"colab-old": {
			"instance_id":          "inst-old",
			"consecutive_failures": 4,
			"cooldown_until":       expired.Unix(),
			"last_error":           "old failure",
			"updated_at":           expired.Unix(),
			"checkout_quarantined": true,
			"checkout_path":        "/work/bridge",
			"checkout_reason":      "缺 .git（不是 git checkout）",
			"checkout_since":       now.Add(-3 * time.Hour).Unix(),
			"checkout_instance_id": "inst-old",
			"checkout_repo":        "/work/bridge",
			"checkout_expires_at":  expired.Unix(),
			"checkout_key_version": 2,
		},
		// No since/expires_at: this record can never expire and used to block
		// the same instance forever.
		"colab-lock": {
			"instance_id":          "inst-lock",
			"updated_at":           now.Add(-time.Hour).Unix(),
			"checkout_quarantined": true,
			"checkout_path":        "/work/bridge",
			"checkout_instance_id": "inst-lock",
			"checkout_repo":        "/work/bridge",
		},
		// Expired recently: keep one grace window so the placement gate can
		// still do its read-only reprobe and renew/clear it.
		"colab-recent": {
			"instance_id":          "inst-recent",
			"consecutive_failures": 2,
			"cooldown_until":       recent.Unix(),
			"updated_at":           recent.Unix(),
			"checkout_quarantined": true,
			"checkout_path":        "/work/bridge",
			"checkout_since":       recent.Add(-CheckoutQuarantineTTL).Unix(),
			"checkout_instance_id": "inst-recent",
			"checkout_repo":        "/work/bridge",
			"checkout_expires_at":  recent.Unix(),
		},
		"colab-active": {
			"instance_id":          "inst-active",
			"consecutive_failures": 1,
			"cooldown_until":       now.Add(time.Hour).Unix(),
			"updated_at":           now.Unix(),
			"checkout_quarantined": true,
			"checkout_path":        "/work/bridge",
			"checkout_since":       now.Unix(),
			"checkout_instance_id": "inst-active",
			"checkout_repo":        "/work/bridge",
			"checkout_expires_at":  now.Add(time.Hour).Unix(),
		},
	})

	if h, ok := st.Health["colab-old"]; ok {
		t.Fatalf("expired quarantine/cooldown residue must be pruned, still present: %+v", h)
	}
	m := &Manager{Policy: testPolicy(), Colab: st}
	cLock := checkoutTestCandidate("colab-lock", now)
	cLock.RuntimeID = "inst-lock"
	if adm := m.ColabAdmission(cLock, now); !adm.Admitted {
		t.Fatalf("no-anchor quarantine must not lock the backend forever: admitted=%v code=%s reason=%s health=%+v",
			adm.Admitted, adm.Code, adm.Reason, adm.Health)
	}
	if _, ok := st.Health["colab-lock"]; ok {
		t.Fatalf("no-anchor quarantine record must be dropped, still present: %+v", st.Health["colab-lock"])
	}

	recentHealth := st.Health["colab-recent"]
	if len(recentHealth.CheckoutQuarantines) != 1 {
		t.Fatalf("recently expired quarantine must stay for reprobe: %+v", recentHealth)
	}
	if recentHealth.CooldownUntil != recent.Unix() || recentHealth.ConsecutiveFailures != 2 {
		t.Fatalf("recently expired cooldown must stay for half-open probe: %+v", recentHealth)
	}
	if !CheckoutQuarantineExpiredFor(recentHealth, "inst-recent", "/work/bridge", now) {
		t.Fatalf("recently expired quarantine must still be visible as expired: %+v", recentHealth)
	}

	active := st.Health["colab-active"]
	if !active.CheckoutQuarantined || active.CooldownUntil != now.Add(time.Hour).Unix() {
		t.Fatalf("active quarantine/cooldown must be preserved: %+v", active)
	}
}

// Overflow cooldown residue is pruned too, but the OOM kill watermark is
// cumulative and must survive cleanup (otherwise old kills are counted twice).
func TestColdStartPrunesExpiredOverflowResidueKeepsKillWatermark(t *testing.T) {
	now := time.Now()
	expired := now.Add(-2 * time.Hour)
	st := loadCheckoutHealthCold(t, map[string]map[string]any{
		"colab-overflow": {
			"instance_id":             "inst-overflow",
			"overflow_failures":       3,
			"overflow_cooldown_until": expired.Unix(),
			"overflow_last_error":     "oom",
			"overflow_evidence":       "memory.max hit",
			"overflow_updated_at":     expired.Unix(),
			"overflow_health_kills":   7,
			"updated_at":              expired.Unix(),
		},
	})
	h := st.Health["colab-overflow"]
	if h.OverflowFailures != 0 || h.OverflowCooldownUntil != 0 || h.OverflowLastError != "" || h.OverflowEvidence != "" {
		t.Fatalf("expired overflow residue must be pruned: %+v", h)
	}
	if h.OverflowHealthKills != 7 {
		t.Fatalf("kill watermark must survive cleanup: %+v", h)
	}
}

// In-process reloads must keep expired records: the placement gate still
// needs to see them to run its read-only reprobe and renew/clear them.
func TestReloadKeepsExpiredQuarantineForReprobe(t *testing.T) {
	now := time.Now()
	st := newCheckoutTestState(t)
	writeCheckoutHealthFixture(t, st, map[string]map[string]any{
		"colab-a": {
			"instance_id":          "inst-a",
			"updated_at":           now.Add(-2 * time.Hour).Unix(),
			"checkout_quarantined": true,
			"checkout_path":        "/work/bridge",
			"checkout_since":       now.Add(-3 * time.Hour).Unix(),
			"checkout_instance_id": "inst-a",
			"checkout_repo":        "/work/bridge",
			"checkout_expires_at":  now.Add(-2 * time.Hour).Unix(),
		},
	})
	if !CheckoutQuarantineExpiredFor(st.Health["colab-a"], "inst-a", "/work/bridge", now) {
		t.Fatalf("reload must preserve an expired record for the gate reprobe: %+v", st.Health["colab-a"])
	}
}
