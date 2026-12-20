package supplyread

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func TestReadStrictlyPassiveWALNoSidecars(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bridge.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`PRAGMA journal_mode=WAL`,
		`CREATE TABLE pool_watermark (observed_at_ms INTEGER, pool TEXT, relay_agents INTEGER,
			relay_observed INTEGER, provider_active INTEGER, provider_observed INTEGER,
			active_minus_agents INTEGER, cooldown_until_max INTEGER, successor_state TEXT)`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	db.Close()
	for _, s := range []string{"-wal", "-shm"} {
		if _, err := os.Stat(path + s); !os.IsNotExist(err) {
			t.Fatalf("expected cold WAL fixture before read: %s %v", s, err)
		}
	}
	nowMS := time.Now().UnixMilli()
	sum, err := Read(context.Background(), path, nowMS)
	if err != nil {
		t.Fatal(err)
	}
	if sum.Available {
		t.Fatalf("no rows should be unavailable: %+v", sum)
	}
	for _, s := range []string{"-wal", "-shm"} {
		if _, err := os.Stat(path + s); !os.IsNotExist(err) {
			t.Fatalf("Read created sidecar %s: %v", s, err)
		}
	}
	if info, err := os.Stat(path); err != nil || info.Size() == 0 {
		t.Fatal("db missing after read")
	}
}

func TestReadCorruptDBReturnsError(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "corrupt.db")
	if err := os.WriteFile(path, []byte("not a sqlite database"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(context.Background(), path, time.Now().UnixMilli()); err == nil {
		t.Fatal("corrupt db must return an error, not no_data")
	}
}
