package bridgedb

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func writeFixtureBackup(t *testing.T, path string, mtime time.Time, marker string) {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path))
	if err != nil {
		t.Fatalf("open fixture sqlite %s: %v", path, err)
	}
	if _, err := db.Exec(`CREATE TABLE marker(v TEXT); INSERT INTO marker(v) VALUES(?)`, marker); err != nil {
		_ = db.Close()
		t.Fatalf("seed fixture sqlite %s: %v", path, err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close fixture sqlite %s: %v", path, err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatalf("chtimes %s: %v", path, err)
	}
}

func writeFixtureGarbage(t *testing.T, path string, mtime time.Time) {
	t.Helper()
	if err := os.WriteFile(path, []byte("not a sqlite backup at all"), 0o600); err != nil {
		t.Fatalf("write garbage %s: %v", path, err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatalf("chtimes %s: %v", path, err)
	}
}

func fixtureDBPath(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	// Create a real live DB so backup generation has a valid source.
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(dbPath))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA journal_mode=WAL; CREATE TABLE live(v TEXT); INSERT INTO live(v) VALUES('live-row')`); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	return dbPath
}

func backupNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "bridge.db.bak-pre") || e.Name() == "bridge.db.bak" {
			out = append(out, e.Name())
		}
	}
	return out
}

// FAIL-FIRST fixture matching production shape: bridge.db plus accumulated
// bridge.db.bak-pre<sha7>-<date> backups from prior deploys. Current behavior
// has no integrated cleanup, so CreateBackup must fail this test red.
func TestBackupAccumulationOverLimitCleansAfterWrite(t *testing.T) {
	dbPath := fixtureDBPath(t)
	dir := filepath.Dir(dbPath)
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	// Production shape: two older backups beside the live DB.
	old1 := filepath.Join(dir, "bridge.db.bak-pre493e724-20261222")
	old2 := filepath.Join(dir, "bridge.db.bak-pre493e724-20261223")
	writeFixtureBackup(t, old1, now.Add(-48*time.Hour), "old-1")
	writeFixtureBackup(t, old2, now.Add(-24*time.Hour), "old-2")

	res, err := CreateBackup(context.Background(), BackupOptions{
		DBPath: dbPath, Revision: "abcdef123456", Now: now,
	})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	if res.Path == "" {
		t.Fatal("backup path empty")
	}
	if !strings.Contains(filepath.Base(res.Path), ".bak-preabcdef1-20261224") {
		t.Fatalf("unexpected backup name: %s", filepath.Base(res.Path))
	}
	names := backupNames(t, dir)
	if len(names) != 1 {
		t.Fatalf("backup accumulation not cleaned: remaining=%v retention=%+v", names, res.Retention)
	}
	if filepath.Base(res.Path) != names[0] {
		t.Fatalf("cleanup deleted newest backup: remaining=%v newest=%s", names, res.Path)
	}
	if res.Retention.Deleted != 2 || res.Retention.NewestVerified != true {
		t.Fatalf("cleanup not triggered/verified: %+v", res.Retention)
	}
}

// FAIL-FIRST: newest backup is protected even when older files are over limit.
func TestPruneNeverDeletesNewestBackup(t *testing.T) {
	dbPath := fixtureDBPath(t)
	dir := filepath.Dir(dbPath)
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	newest := filepath.Join(dir, "bridge.db.bak-pre493e724-20261223")
	older := filepath.Join(dir, "bridge.db.bak-pre493e724-20261222")
	writeFixtureBackup(t, older, now.Add(-72*time.Hour), "older")
	writeFixtureBackup(t, newest, now.Add(-30*time.Hour), "newest")
	res, err := PruneBackups(context.Background(), PruneOptions{DBPath: dbPath, Now: now})
	if err != nil {
		t.Fatalf("PruneBackups: %v", err)
	}
	if res.Kept != 1 || res.Deleted != 1 || len(res.DeletedPaths) != 1 || res.DeletedPaths[0] != older {
		t.Fatalf("unexpected prune result=%+v", res)
	}
	if _, err := os.Stat(newest); err != nil {
		t.Fatalf("newest backup deleted: %v", err)
	}
}

// FAIL-FIRST: corrupt newest backup must abort cleanup, never delete older good
// backups (and never delete the bad newest file itself).
func TestPruneAbortsWhenNewestBackupCorrupt(t *testing.T) {
	dbPath := fixtureDBPath(t)
	dir := filepath.Dir(dbPath)
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	older := filepath.Join(dir, "bridge.db.bak-pre493e724-20261222")
	badNewest := filepath.Join(dir, "bridge.db.bak-pre493e724-20261223")
	writeFixtureBackup(t, older, now.Add(-72*time.Hour), "older-good")
	writeFixtureGarbage(t, badNewest, now.Add(-1*time.Hour))
	res, err := PruneBackups(context.Background(), PruneOptions{DBPath: dbPath, Now: now})
	if err == nil {
		t.Fatalf("expected error for corrupt newest, got result=%+v", res)
	}
	if res.FailureClass != FailurePermanent {
		t.Fatalf("failure class=%q want permanent result=%+v", res.FailureClass, res)
	}
	if res.Deleted != 0 {
		t.Fatalf("deleted files despite corrupt newest: %+v", res)
	}
	for _, p := range []string{older, badNewest} {
		if _, statErr := os.Stat(p); statErr != nil {
			t.Fatalf("backup was deleted on failed verification: %s err=%v", p, statErr)
		}
	}
}

// PASS_TO_PASS: normal backup generation, rollback read, and no-clobber naming.
func TestCreateBackupReadableAndRollbackRead(t *testing.T) {
	dbPath := fixtureDBPath(t)
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	res, err := CreateBackup(context.Background(), BackupOptions{DBPath: dbPath, Revision: "1234567", Now: now})
	if err != nil {
		t.Fatalf("CreateBackup: %v", err)
	}
	fi, err := os.Stat(res.Path)
	if err != nil || fi.Size() == 0 || fi.Size() != res.Size {
		t.Fatalf("backup stat=%v err=%v result=%+v", fi, err, res)
	}
	raw, err := os.ReadFile(res.Path)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	if hex.EncodeToString(sum[:]) != res.SHA256 {
		t.Fatalf("sha256 mismatch result=%s actual=%x", res.SHA256, sum)
	}
	// Rollback read: backups are zstd now, so restore (decompress +
	// integrity_check) then open the restored image read-only.
	restored := filepath.Join(filepath.Dir(dbPath), "restored.db")
	if _, err := RestoreBackup(context.Background(), res.Path, restored); err != nil {
		t.Fatalf("RestoreBackup: %v", err)
	}
	ro, err := sql.Open("sqlite", "file:"+filepath.ToSlash(restored)+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer ro.Close()
	var got string
	if err := ro.QueryRow(`SELECT v FROM live LIMIT 1`).Scan(&got); err != nil || got != "live-row" {
		t.Fatalf("rollback read got=%q err=%v", got, err)
	}
	// A second backup same day must not overwrite the first.
	res2, err := CreateBackup(context.Background(), BackupOptions{DBPath: dbPath, Revision: "1234567", Now: now})
	if err != nil {
		t.Fatalf("second CreateBackup: %v", err)
	}
	if res2.Path == res.Path {
		t.Fatalf("second backup overwrote first path %s", res.Path)
	}
}

// PASS_TO_PASS: empty directory is a clean no-op.
func TestPruneEmptyDirNoop(t *testing.T) {
	dbPath := fixtureDBPath(t)
	// Remove live DB family too, leaving an empty dir.
	dir := filepath.Dir(dbPath)
	for _, suffix := range []string{"", "-wal", "-shm"} {
		_ = os.Remove(dbPath + suffix)
	}
	res, err := PruneBackups(context.Background(), PruneOptions{DBPath: dbPath, Now: time.Now().UTC()})
	if err != nil {
		t.Fatalf("PruneBackups empty: %v", err)
	}
	if res.Deleted != 0 || res.Kept != 0 || res.Candidates != 0 {
		t.Fatalf("empty dir result=%+v", res)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 0 {
		t.Fatalf("empty dir was polluted: %v", entries)
	}
}

// PASS_TO_PASS: concurrent backup writes serialize and leave valid newest.
func TestConcurrentBackupWritesSerialize(t *testing.T) {
	dbPath := fixtureDBPath(t)
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	var wg sync.WaitGroup
	errs := make(chan error, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := CreateBackup(context.Background(), BackupOptions{
				DBPath: dbPath, Revision: "abcdef1", Now: now.Add(time.Duration(i) * time.Second),
			})
			errs <- err
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent CreateBackup: %v", err)
		}
	}
	names := backupNames(t, filepath.Dir(dbPath))
	if len(names) != 1 {
		t.Fatalf("concurrent writes left %d backups: %v", len(names), names)
	}
	// Newest backup is .zst: verify via the restore path (decompress +
	// integrity_check inside RestoreBackup).
	restored := filepath.Join(filepath.Dir(dbPath), "restored-concurrent.db")
	if _, err := RestoreBackup(context.Background(), filepath.Join(filepath.Dir(dbPath), names[0]), restored); err != nil {
		t.Fatalf("newest backup restore verify: %v", err)
	}
}

// PASS_TO_PASS: dry-run lists production-shape accumulation without deleting.
func TestPruneDryRunListsWithoutDeleting(t *testing.T) {
	dbPath := fixtureDBPath(t)
	dir := filepath.Dir(dbPath)
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	var paths []string
	for i, day := range []string{"20261221", "20261222", "20261223"} {
		p := filepath.Join(dir, "bridge.db.bak-pre493e724-"+day)
		writeFixtureBackup(t, p, now.Add(-time.Duration(3-i)*48*time.Hour), "day-"+day)
		paths = append(paths, p)
	}
	res, err := PruneBackups(context.Background(), PruneOptions{DBPath: dbPath, Now: now, DryRun: true})
	if err != nil {
		t.Fatalf("PruneBackups dry-run: %v", err)
	}
	if res.Deleted != 0 || res.WouldDelete != 2 || res.Kept != 1 {
		t.Fatalf("dry-run result=%+v", res)
	}
	for _, p := range paths {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("dry-run deleted %s: %v", p, err)
		}
	}
}

func TestBackupPolicyManifestRollbackAndDisable(t *testing.T) {
	dbPath := fixtureDBPath(t)
	dir := filepath.Dir(dbPath)
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	for i, day := range []string{"20261221", "20261222", "20261223"} {
		p := filepath.Join(dir, "bridge.db.bak-pre493e724-"+day)
		writeFixtureBackup(t, p, now.Add(-time.Duration(3-i)*48*time.Hour), "day-"+day)
	}
	// Roll back via a manifest override: keep 2, no age limit.
	manifest := map[string]any{
		"schema": "bridge-db-backup-policy/v1", "revision": "rollback-test",
		"retention": map[string]any{"keep_count": 2, "max_age_hours": 0, "verify_latest": true},
		"naming":    map[string]any{"backup_prefix": ".bak-pre", "date_layout": "20060102", "patterns": []string{".bak-pre", ".db.bak"}},
		"rollback":  map[string]any{"disable_env": "BRIDGE_DB_BACKUP_RETENTION_DISABLED", "policy_env": "BRIDGE_DB_BACKUP_POLICY"},
	}
	raw, _ := json.Marshal(manifest)
	policyPath := filepath.Join(t.TempDir(), "rollback-policy.json")
	if err := os.WriteFile(policyPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	res, err := PruneBackups(context.Background(), PruneOptions{DBPath: dbPath, PolicyPath: policyPath, Now: now, DryRun: true})
	if err != nil {
		t.Fatalf("override policy: %v", err)
	}
	if res.Kept != 2 || res.WouldDelete != 1 {
		t.Fatalf("rollback manifest result=%+v", res)
	}
	// Disable escape env: no deletion.
	t.Setenv("BRIDGE_DB_BACKUP_RETENTION_DISABLED", "1")
	res, err = PruneBackups(context.Background(), PruneOptions{DBPath: dbPath, Now: now})
	if err != nil {
		t.Fatalf("disabled prune: %v", err)
	}
	if res.Status != "disabled" || res.Deleted != 0 || res.WouldDelete != 0 {
		t.Fatalf("disabled result=%+v", res)
	}
}

func TestBackupFailureClassificationSinglePlace(t *testing.T) {
	if got := ClassifyBackupFailure(context.DeadlineExceeded); got != FailureTransient {
		t.Fatalf("deadline class=%q want transient", got)
	}
	if got := ClassifyBackupFailure(context.Canceled); got != FailureTransient {
		t.Fatalf("canceled class=%q want transient", got)
	}
	if got := ClassifyBackupFailure(os.ErrPermission); got != FailurePermanent {
		t.Fatalf("permission class=%q want permanent", got)
	}
	if got := ClassifyBackupFailure(os.ErrNotExist); got != FailurePermanent {
		t.Fatalf("notexist class=%q want permanent", got)
	}
	if got := ClassifyBackupFailure(errors.New("corrupt sqlite backup")); got != FailurePermanent {
		t.Fatalf("corrupt class=%q want permanent", got)
	}
}

func TestDefaultBackupPolicyManifestMatchesDeployCopy(t *testing.T) {
	embedded, err := LoadBackupPolicy("")
	if err != nil {
		t.Fatalf("load embedded policy: %v", err)
	}
	if embedded.Schema != "bridge-db-backup-policy/v1" || embedded.Retention.KeepCount < 1 || embedded.Retention.MaxAgeHours <= 0 || !embedded.Retention.VerifyLatest {
		t.Fatalf("bad embedded policy: %+v", embedded)
	}
	deployPath := filepath.Join("..", "..", "deploy", "bridge-db-backup-policy.json")
	deployRaw, err := os.ReadFile(deployPath)
	if err != nil {
		t.Fatalf("read deploy manifest: %v", err)
	}
	var deploy BackupPolicyManifest
	if err := json.Unmarshal(deployRaw, &deploy); err != nil {
		t.Fatalf("parse deploy manifest: %v", err)
	}
	if deploy.Schema != embedded.Schema || deploy.Revision != embedded.Revision || deploy.Retention != embedded.Retention {
		t.Fatalf("deploy manifest drift: deploy=%+v embedded=%+v", deploy, embedded)
	}
}
