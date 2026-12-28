package dash

import (
	"path/filepath"
	"testing"
	"time"
)

func TestDefaultOffDoesNotClobberAppliedMarker(t *testing.T) {
	path := filepath.Join(t.TempDir(), "marker.json")
	if err := syncDBReadAppliedMarker(path, true, "enabled_evidence_60f_1821s", time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := syncDBReadAppliedMarker(path, false, "default_off", time.Now()); err != nil {
		t.Fatal(err)
	}
	m, err := readDBReadAppliedMarker(path)
	if err != nil {
		t.Fatal(err)
	}
	if !m.Applied {
		t.Fatalf("default_off clobbered marker: %+v", m)
	}
	// rollback must still clear
	if err := syncDBReadAppliedMarker(path, false, "rollback_disabled", time.Now()); err != nil {
		t.Fatal(err)
	}
	m, _ = readDBReadAppliedMarker(path)
	if m.Applied {
		t.Fatalf("rollback did not clear: %+v", m)
	}
}
