package bridgedb

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// FAIL-FIRST (storage-db-backup 20261224): backup must land zstd-compressed
// (.bak.zst), restore must decompress + integrity_check with authority row
// counts identical, and the compressed size must be a fraction of plain.
func TestCreateBackupZstdRestoreRoundTrip(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA journal_mode=WAL;
		CREATE TABLE cred_authority(id TEXT PRIMARY KEY, v TEXT);
		CREATE TABLE lane_events(id INTEGER PRIMARY KEY, kind TEXT, payload TEXT)`); err != nil {
		t.Fatal(err)
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 50; i++ {
		if _, err := tx.Exec(`INSERT INTO cred_authority(id,v) VALUES(?,?)`,
			"cred-"+strings.Repeat("x", 4)+string(rune('a'+i%26))+string(rune('0'+i/26)), "authority-row"); err != nil {
			t.Fatal(err)
		}
	}
	payload := strings.Repeat("illegal_transition reconcile append ", 8)
	for i := 0; i < 20000; i++ {
		if _, err := tx.Exec(`INSERT INTO lane_events(kind,payload) VALUES('illegal_transition',?)`, payload); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	srcInfo, err := os.Stat(dbPath)
	if err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 24, 19, 0, 0, 0, time.UTC)
	res, err := CreateBackup(context.Background(), BackupOptions{DBPath: dbPath, Revision: "abcdef1", Now: now})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	if !strings.HasSuffix(res.Path, ".zst") {
		t.Fatalf("backup not zstd-compressed: %s", res.Path)
	}
	if res.Size <= 0 || res.Size*2 >= srcInfo.Size() {
		t.Fatalf("compressed size %d not < half of plain %d", res.Size, srcInfo.Size())
	}
	t.Logf("plain=%d compressed=%d ratio=%.3f", srcInfo.Size(), res.Size, float64(res.Size)/float64(srcInfo.Size()))

	// Restore drill: decompress + integrity + authority counts.
	dest := filepath.Join(dir, "restored.db")
	if _, err := RestoreBackup(context.Background(), res.Path, dest); err != nil {
		t.Fatalf("RestoreBackup: %v", err)
	}
	ro, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dest)+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	var integrity string
	if err := ro.QueryRow(`PRAGMA integrity_check`).Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatalf("restored integrity=%q err=%v", integrity, err)
	}
	var credRows, eventRows int
	if err := ro.QueryRow(`SELECT COUNT(*) FROM cred_authority`).Scan(&credRows); err != nil || credRows != 50 {
		t.Fatalf("cred_authority rows=%d err=%v want 50", credRows, err)
	}
	if err := ro.QueryRow(`SELECT COUNT(*) FROM lane_events`).Scan(&eventRows); err != nil || eventRows != 20000 {
		t.Fatalf("lane_events rows=%d err=%v want 20000", eventRows, err)
	}
	// Restore must refuse to clobber an existing destination.
	if _, err := RestoreBackup(context.Background(), res.Path, dest); err == nil {
		t.Fatal("RestoreBackup clobbered existing destination")
	}
}

// FAIL-FIRST: keep1 retention must treat .zst as the newest verified backup
// and delete older legacy plain backups; a corrupt .zst newest aborts prune.
func TestPruneZstdNewestAndCorruptZstdAborts(t *testing.T) {
	dbPath := fixtureDBPath(t)
	dir := filepath.Dir(dbPath)
	now := time.Date(2026, 12, 24, 19, 0, 0, 0, time.UTC)
	legacy := filepath.Join(dir, "bridge.db.bak-pre493e724-20261223")
	writeFixtureBackup(t, legacy, now.Add(-24*time.Hour), "legacy-plain")

	res, err := CreateBackup(context.Background(), BackupOptions{DBPath: dbPath, Revision: "abcdef1", Now: now})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	if !strings.HasSuffix(res.Path, ".zst") {
		t.Fatalf("backup not zstd: %s", res.Path)
	}
	if _, err := os.Stat(legacy); !os.IsNotExist(err) {
		t.Fatalf("legacy plain backup not pruned under keep1: err=%v", err)
	}
	if !res.Retention.NewestVerified {
		t.Fatalf("zst newest not verified: %+v", res.Retention)
	}

	// Corrupt the .zst newest: prune must abort and delete nothing.
	older := filepath.Join(dir, "bridge.db.bak-pre493e724-20261222")
	writeFixtureBackup(t, older, now.Add(-72*time.Hour), "older-good")
	if err := os.WriteFile(res.Path, []byte("not zstd at all"), 0o600); err != nil {
		t.Fatal(err)
	}
	pr, err := PruneBackups(context.Background(), PruneOptions{DBPath: dbPath, Now: now.Add(time.Hour)})
	if err == nil {
		t.Fatalf("expected prune abort on corrupt zst newest, got %+v", pr)
	}
	if pr.Deleted != 0 {
		t.Fatalf("deleted despite corrupt zst newest: %+v", pr)
	}
	if _, err := os.Stat(older); err != nil {
		t.Fatalf("older backup deleted on failed zst verification: %v", err)
	}
}

// FAIL-FIRST: write DSN must cap the WAL via journal_size_limit=32MiB and an
// explicit wal_autocheckpoint on every new connection.
func TestWriteDSNWALCaps(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bridge.db")
	db, err := sql.Open("sqlite", sqliteDSN(path, false))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	var limit int64
	if err := db.QueryRow(`PRAGMA journal_size_limit`).Scan(&limit); err != nil {
		t.Fatal(err)
	}
	if limit != 32*1024*1024 {
		t.Fatalf("journal_size_limit=%d want %d", limit, 32*1024*1024)
	}
	var checkpoint int64
	if err := db.QueryRow(`PRAGMA wal_autocheckpoint`).Scan(&checkpoint); err != nil {
		t.Fatal(err)
	}
	if checkpoint != 1000 {
		t.Fatalf("wal_autocheckpoint=%d want 1000", checkpoint)
	}
}

// FAIL-FIRST: dash collect with unchanged watermarks must add zero
// dash_snapshots rows (heartbeat only); a changed watermark adds one row.
func TestDashSnapshotChangeOnlyWrite(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), Role: "test"})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	snap := func(observed int64, comps []DashComponent) DashSnapshot {
		return DashSnapshot{ObservedAtMS: observed, ComponentsPresent: true, Components: comps}
	}
	comps := []DashComponent{{Name: "b1", Kind: "leased", URL: "http://127.0.0.1:1", State: "active", UpdatedAt: 100}}
	count := func() (int, int64) {
		var n int
		var newest int64
		if err := st.db.QueryRowContext(ctx,
			`SELECT COUNT(*), COALESCE(MAX(collected_at),0) FROM dash_snapshots`).Scan(&n, &newest); err != nil {
			t.Fatal(err)
		}
		return n, newest
	}
	if _, err := st.SyncDashSnapshot(ctx, snap(1000, comps)); err != nil {
		t.Fatal(err)
	}
	if n, newest := count(); n != 1 || newest != 1000 {
		t.Fatalf("first collect rows=%d newest=%d want 1/1000", n, newest)
	}
	if _, err := st.SyncDashSnapshot(ctx, snap(2000, comps)); err != nil {
		t.Fatal(err)
	}
	if n, newest := count(); n != 1 || newest != 2000 {
		t.Fatalf("unchanged collect rows=%d newest=%d want 1/2000 (zero new rows, heartbeat)", n, newest)
	}
	changed := []DashComponent{
		{Name: "b1", Kind: "leased", URL: "http://127.0.0.1:1", State: "active", UpdatedAt: 100},
		{Name: "b2", Kind: "remote", URL: "http://127.0.0.1:2", State: "active", UpdatedAt: 100},
	}
	if _, err := st.SyncDashSnapshot(ctx, snap(3000, changed)); err != nil {
		t.Fatal(err)
	}
	if n, newest := count(); n != 2 || newest != 3000 {
		t.Fatalf("changed collect rows=%d newest=%d want 2/3000", n, newest)
	}
}
