package bridgedb

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// AutoVacuumIncremental is the PRAGMA auto_vacuum value for INCREMENTAL.
const AutoVacuumIncremental = 2

// MigrateAutoVacuumIncremental converts an existing database file to
// auto_vacuum=INCREMENTAL so deleted rows/indexes return pages to the OS via
// incremental_vacuum instead of only entering the freelist (production
// bridge.db: freelist=0, auto_vacuum=0, 2026-12-24).
//
// It never runs implicitly: callers must pass enabled=true (operator switch).
// The conversion VACUUMs into a sibling temp file, sets the pragma, verifies
// integrity_check, then swaps files keeping the original as <path>.pre-autovacuum.
// The caller must stop writers first; this is a maintenance-window operation.
func MigrateAutoVacuumIncremental(ctx context.Context, path string, enabled bool) (bool, error) {
	if !enabled {
		return false, nil
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return false, err
	}
	if _, err := os.Stat(abs); err != nil {
		return false, err
	}
	cur, err := readAutoVacuum(ctx, abs)
	if err != nil {
		return false, err
	}
	if cur == AutoVacuumIncremental {
		return false, nil
	}
	tmp := abs + ".autovacuum-tmp"
	_ = os.Remove(tmp)
	db, err := sql.Open("sqlite", sqliteDSN(abs, false))
	if err != nil {
		return false, err
	}
	quoted := strings.ReplaceAll(tmp, "'", "''")
	_, err = db.ExecContext(ctx, "VACUUM INTO '"+quoted+"'")
	_ = db.Close()
	if err != nil {
		_ = os.Remove(tmp)
		return false, fmt.Errorf("bridgedb: autovacuum vacuum into: %w", err)
	}
	ndb, err := sql.Open("sqlite", sqliteDSN(tmp, false))
	if err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	if _, err := ndb.ExecContext(ctx, `PRAGMA auto_vacuum=INCREMENTAL`); err != nil {
		_ = ndb.Close()
		_ = os.Remove(tmp)
		return false, fmt.Errorf("bridgedb: autovacuum pragma: %w", err)
	}
	if _, err := ndb.ExecContext(ctx, `VACUUM`); err != nil {
		_ = ndb.Close()
		_ = os.Remove(tmp)
		return false, fmt.Errorf("bridgedb: autovacuum vacuum: %w", err)
	}
	var integrity string
	err = ndb.QueryRowContext(ctx, `PRAGMA integrity_check`).Scan(&integrity)
	_ = ndb.Close()
	if err != nil || integrity != "ok" {
		_ = os.Remove(tmp)
		return false, fmt.Errorf("bridgedb: autovacuum integrity_check=%q err=%v", integrity, err)
	}
	got, err := readAutoVacuum(ctx, tmp)
	if err != nil || got != AutoVacuumIncremental {
		_ = os.Remove(tmp)
		return false, fmt.Errorf("bridgedb: autovacuum verify=%d err=%v", got, err)
	}
	backup := abs + ".pre-autovacuum"
	if err := os.Rename(abs, backup); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	if err := os.Rename(tmp, abs); err != nil {
		_ = os.Rename(backup, abs)
		return false, err
	}
	return true, nil
}

func readAutoVacuum(ctx context.Context, path string) (int, error) {
	db, err := sql.Open("sqlite", sqliteDSN(path, true))
	if err != nil {
		return 0, err
	}
	defer db.Close()
	var v int
	err = db.QueryRowContext(ctx, `PRAGMA auto_vacuum`).Scan(&v)
	return v, err
}
