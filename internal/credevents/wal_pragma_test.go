package credevents

import (
	"database/sql"
	"path/filepath"
	"testing"
)

// FAIL-FIRST (storage-db-backup 20261224): write DSN caps WAL growth.
func TestWriteDSNWALCaps(t *testing.T) {
	db, err := sql.Open("sqlite", sqliteDSN(filepath.Join(t.TempDir(), "cred.db"), false))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	var limit, checkpoint int64
	if err := db.QueryRow(`PRAGMA journal_size_limit`).Scan(&limit); err != nil {
		t.Fatal(err)
	}
	if limit != 32*1024*1024 {
		t.Fatalf("journal_size_limit=%d want %d", limit, 32*1024*1024)
	}
	if err := db.QueryRow(`PRAGMA wal_autocheckpoint`).Scan(&checkpoint); err != nil {
		t.Fatal(err)
	}
	if checkpoint != 1000 {
		t.Fatalf("wal_autocheckpoint=%d want 1000", checkpoint)
	}
}
