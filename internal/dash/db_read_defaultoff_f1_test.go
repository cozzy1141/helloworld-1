package dash

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// F1: a process that was never armed (reason=default_off, e.g. dash-tasks
// sharing the state volume without BRIDGE_DASH_DB_READ_ENABLE) has no
// authority over the applied marker. It must neither create nor overwrite
// it; otherwise it clobbers the authoritative writer's marker every
// Refresh round. Rollback (rollback_disabled) remains authoritative and
// must still clear applied.
func TestSyncDBReadAppliedMarkerDefaultOffDoesNotClobber(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "dash-db-read-applied.json")

	// Authoritative writer earns applied.
	if err := syncDBReadAppliedMarker(path, true, "enabled_evidence_30f_1800s", time.UnixMilli(1700000000000)); err != nil {
		t.Fatalf("seed applied marker: %v", err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read seeded marker: %v", err)
	}

	// Unarmed process runs a round: marker must be byte-identical.
	if err := syncDBReadAppliedMarker(path, false, "default_off", time.UnixMilli(1700000060000)); err != nil {
		t.Fatalf("default_off sync: %v", err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read marker after default_off: %v", err)
	}
	if string(after) != string(before) {
		t.Fatalf("default_off clobbered marker:\nbefore=%s\nafter =%s", before, after)
	}
	marker, err := readDBReadAppliedMarker(path)
	if err != nil {
		t.Fatalf("parse marker: %v", err)
	}
	if !marker.Applied || marker.Reason != "enabled_evidence_30f_1800s" {
		t.Fatalf("marker = %+v, want applied enabled_evidence_30f_1800s", marker)
	}

	// Rollback still clears.
	if err := syncDBReadAppliedMarker(path, false, "rollback_disabled", time.UnixMilli(1700000120000)); err != nil {
		t.Fatalf("rollback sync: %v", err)
	}
	marker, err = readDBReadAppliedMarker(path)
	if err != nil {
		t.Fatalf("parse marker after rollback: %v", err)
	}
	if marker.Applied || marker.Reason != "rollback_disabled" {
		t.Fatalf("marker after rollback = %+v, want applied=false rollback_disabled", marker)
	}
}

// F1: default_off with no existing marker must not create one (nor its
// lock/dir side effects beyond what already exists).
func TestSyncDBReadAppliedMarkerDefaultOffCreatesNothing(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sub", "dash-db-read-applied.json")
	if err := syncDBReadAppliedMarker(path, false, "default_off", time.Now()); err != nil {
		t.Fatalf("default_off sync: %v", err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("default_off created marker, stat err=%v", err)
	}
}
