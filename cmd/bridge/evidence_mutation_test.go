package main

import (
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func TestEvidenceDBDefaultBranches(t *testing.T) {
	t.Setenv("BRIDGE_EVIDENCE_DB", "  /tmp/explicit.db  ")
	t.Setenv("BRIDGE_DB_ENABLE", "off")
	if got := evidenceDBDefault(); got != "/tmp/explicit.db" {
		t.Fatalf("explicit env=%q", got)
	}
	t.Setenv("BRIDGE_EVIDENCE_DB", "   ")
	t.Setenv("BRIDGE_DB_ENABLE", "evidence")
	if got := evidenceDBDefault(); got != bridgedb.DefaultPath() {
		t.Fatalf("evidence domain=%q want %q", got, bridgedb.DefaultPath())
	}
	t.Setenv("BRIDGE_DB_ENABLE", "dash")
	if got := evidenceDBDefault(); got != bridgedb.DefaultPath() {
		t.Fatalf("dash domain=%q", got)
	}
	t.Setenv("BRIDGE_DB_ENABLE", "off")
	t.Setenv("BRIDGE_DB_DUAL_WRITE", "")
	t.Setenv("BRIDGE_DB", "")
	if got := evidenceDBDefault(); got != "" {
		t.Fatalf("disabled=%q want empty", got)
	}
}
