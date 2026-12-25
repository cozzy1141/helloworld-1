package bridgedb

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
)

// Smoke: gated migration converts a temp DB to auto_vacuum=INCREMENTAL with
// integrity_check ok; disabled switch is a no-op.
func TestMigrateAutoVacuumIncrementalSmoke(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	db, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE t(x); INSERT INTO t VALUES('a'),('b')`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	changed, err := MigrateAutoVacuumIncremental(ctx, path, false)
	if err != nil || changed {
		t.Fatalf("disabled: changed=%v err=%v", changed, err)
	}
	changed, err = MigrateAutoVacuumIncremental(ctx, path, true)
	if err != nil || !changed {
		t.Fatalf("enabled: changed=%v err=%v", changed, err)
	}
	v, err := readAutoVacuum(ctx, path)
	if err != nil || v != AutoVacuumIncremental {
		t.Fatalf("auto_vacuum=%d err=%v want %d", v, err, AutoVacuumIncremental)
	}
	// Idempotent second run.
	changed, err = MigrateAutoVacuumIncremental(ctx, path, true)
	if err != nil || changed {
		t.Fatalf("second: changed=%v err=%v", changed, err)
	}
}
