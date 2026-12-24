package laneqsink

import (
	"strings"
	"testing"
)

// Real mode is documented as a trio: BRIDGE_LANE_SINK_MODE=real +
// BRIDGE_LANE_ALLOW_REAL=1 + CODEG_TOKEN. Missing ALLOW_REAL must fail
// loudly at startup, never silently run real (or silently shadow).
func TestSinkRealRequiresAllowReal(t *testing.T) {
	t.Setenv("BRIDGE_LANE_ALLOW_REAL", "")
	_, err := New(Config{Mode: "real", Token: "inbound", CodegToken: "codeg"})
	if err == nil || !strings.Contains(err.Error(), "BRIDGE_LANE_ALLOW_REAL") {
		t.Fatalf("real without ALLOW_REAL: err=%v, want explicit ALLOW_REAL error", err)
	}
	t.Setenv("BRIDGE_LANE_ALLOW_REAL", "1")
	if _, err := New(Config{Mode: "real", Token: "inbound", CodegToken: "codeg", LedgerPath: t.TempDir() + "/ledger.jsonl"}); err != nil {
		t.Fatalf("real with trio complete: %v", err)
	}
	// Shadow default unchanged: no ALLOW_REAL needed.
	t.Setenv("BRIDGE_LANE_ALLOW_REAL", "")
	if _, err := New(Config{Mode: "shadow", Token: "inbound", LedgerPath: t.TempDir() + "/ledger.jsonl"}); err != nil {
		t.Fatalf("shadow without ALLOW_REAL: %v", err)
	}
}
