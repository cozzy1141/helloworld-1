package bridgedb

import (
	"context"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/klauspost/compress/zstd"
	"github.com/stickland1101/bridge/internal/fslock"
)

const (
	backupPolicySchema     = "bridge-db-backup-policy/v1"
	defaultDisableEnv      = "BRIDGE_DB_BACKUP_RETENTION_DISABLED"
	defaultPolicyEnv       = "BRIDGE_DB_BACKUP_POLICY"
	defaultLockTimeout     = 10 * time.Second
	backupStateSuffix      = ".backup-retention.json"
	backupLockSuffix       = ".backup.lock"
	backupTempMarker       = ".tmp-"
	backupRetentionLogMark = "event=bridge-db-backup-retention"
	// backupZstdSuffix marks a zstd-compressed backup. Retention patterns
	// match on ".bak-pre" containment, so .bak-pre<rev>-<date>.zst stays in
	// the same keep1 family as legacy plain backups.
	backupZstdSuffix = ".zst"
	// BackupCompressEnv is the rollback escape hatch: 0/false/no/off/
	// disabled writes legacy plain backups again.
	BackupCompressEnv = "BRIDGE_DB_BACKUP_COMPRESS"
)

//go:embed backup_policy.json
var embeddedBackupPolicy []byte

// FailureClass is the single transient/permanent classification used by both
// backup generation and retention cleanup. Keep classification in
// ClassifyBackupFailure; callers must not invent their own retry rules.
type FailureClass string

const (
	FailureTransient FailureClass = "transient"
	FailurePermanent FailureClass = "permanent"
)

var (
	// ErrBackupCorrupt means the newest backup could not be opened or failed
	// SQLite PRAGMA integrity_check. Cleanup aborts without deleting anything.
	ErrBackupCorrupt = errors.New("backup corrupt or unreadable")
	// ErrBackupPolicyInvalid means the embedded or override manifest failed
	// validation. Cleanup fails closed and deletes nothing.
	ErrBackupPolicyInvalid = errors.New("backup policy invalid")
	// ErrBackupLockBusy means another backup/retention operation held the
	// per-DB backup lock for longer than the caller's timeout.
	ErrBackupLockBusy = errors.New("backup lock busy")
	// ErrBackupChanged means a candidate changed between scan and delete.
	ErrBackupChanged = errors.New("backup candidate changed during cleanup")
)

type BackupRetentionPolicy struct {
	KeepCount    int     `json:"keep_count"`
	MaxAgeHours  float64 `json:"max_age_hours"`
	VerifyLatest bool    `json:"verify_latest"`
}

type BackupNamingPolicy struct {
	BackupPrefix string   `json:"backup_prefix"`
	DateLayout   string   `json:"date_layout"`
	Patterns     []string `json:"patterns"`
}

type BackupRollbackPolicy struct {
	DisableEnv string `json:"disable_env"`
	PolicyEnv  string `json:"policy_env"`
	Note       string `json:"note"`
}

// BackupPolicyManifest is the checked-in config manifest. Parameters can be
// rolled back without a code change by pointing BRIDGE_DB_BACKUP_POLICY (or
// --policy) at an older manifest; BRIDGE_DB_BACKUP_RETENTION_DISABLED=1 is the
// emergency escape hatch that skips cleanup entirely.
type BackupPolicyManifest struct {
	Schema    string                `json:"schema"`
	Revision  string                `json:"revision"`
	Retention BackupRetentionPolicy `json:"retention"`
	Naming    BackupNamingPolicy    `json:"naming"`
	Rollback  BackupRollbackPolicy  `json:"rollback"`
}

type BackupRetentionResult struct {
	Status         string       `json:"status"`
	Mode           string       `json:"mode"`
	DBPath         string       `json:"db_path"`
	Dir            string       `json:"dir"`
	PolicySchema   string       `json:"policy_schema,omitempty"`
	PolicyRevision string       `json:"policy_revision,omitempty"`
	KeepCount      int          `json:"keep_count,omitempty"`
	MaxAgeHours    float64      `json:"max_age_hours,omitempty"`
	Candidates     int          `json:"candidates"`
	Kept           int          `json:"kept"`
	WouldDelete    int          `json:"would_delete"`
	Deleted        int          `json:"deleted"`
	DeletedBytes   int64        `json:"deleted_bytes"`
	DeletedPaths   []string     `json:"deleted_paths"`
	KeptPaths      []string     `json:"kept_paths"`
	Newest         string       `json:"newest,omitempty"`
	NewestSize     int64        `json:"newest_size,omitempty"`
	NewestVerified bool         `json:"newest_verified"`
	FailureClass   FailureClass `json:"failure_class,omitempty"`
	Error          string       `json:"error,omitempty"`
	At             string       `json:"at,omitempty"`
}

type BackupResult struct {
	Path             string                `json:"path"`
	Size             int64                 `json:"size"`
	Compressed       bool                  `json:"compressed,omitempty"`
	UncompressedSize int64                 `json:"uncompressed_size,omitempty"`
	SHA256           string                `json:"sha256"`
	Revision         string                `json:"revision"`
	Retention        BackupRetentionResult `json:"retention"`
}

type BackupOptions struct {
	DBPath       string
	Revision     string
	PolicyPath   string
	DisablePrune bool
	PruneDryRun  bool
	Now          time.Time
	Logf         func(string, ...any)
	StatePath    string
}

type PruneOptions struct {
	DBPath      string
	PolicyPath  string
	DryRun      bool
	Now         time.Time
	Logf        func(string, ...any)
	StatePath   string
	LockTimeout time.Duration
}

type backupCandidate struct {
	path  string
	name  string
	size  int64
	mtime time.Time
	info  os.FileInfo
}

// ClassifyBackupFailure is the only transient/permanent classifier for backup
// generation, verification and cleanup. Transient failures are safe to retry
// (cancellation, lock contention, busy/interrupted I/O); everything else is
// permanent and fails closed (corrupt newest, bad policy, permissions,
// missing source, disk full).
func ClassifyBackupFailure(err error) FailureClass {
	if err == nil {
		return ""
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
		errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, ErrBackupLockBusy) ||
		errors.Is(err, ErrBackupChanged) {
		return FailureTransient
	}
	for _, transient := range []error{
		syscall.EAGAIN, syscall.EWOULDBLOCK, syscall.EINTR,
		syscall.EBUSY, syscall.ETIMEDOUT, syscall.EIO,
	} {
		if errors.Is(err, transient) {
			return FailureTransient
		}
	}
	return FailurePermanent
}

func envTruthy(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// LoadBackupPolicy reads the embedded manifest unless overridePath or
// BRIDGE_DB_BACKUP_POLICY points at another manifest (rollback path).
func LoadBackupPolicy(overridePath string) (BackupPolicyManifest, error) {
	path := strings.TrimSpace(overridePath)
	if path == "" {
		path = strings.TrimSpace(os.Getenv(defaultPolicyEnv))
	}
	raw := embeddedBackupPolicy
	source := "embedded"
	if path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return BackupPolicyManifest{}, fmt.Errorf("%w: read %s: %v", ErrBackupPolicyInvalid, path, err)
		}
		raw = b
		source = path
	}
	var m BackupPolicyManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return BackupPolicyManifest{}, fmt.Errorf("%w: parse %s: %v", ErrBackupPolicyInvalid, source, err)
	}
	if m.Schema != backupPolicySchema {
		return BackupPolicyManifest{}, fmt.Errorf("%w: schema %q want %q", ErrBackupPolicyInvalid, m.Schema, backupPolicySchema)
	}
	if strings.TrimSpace(m.Revision) == "" {
		return BackupPolicyManifest{}, fmt.Errorf("%w: empty revision", ErrBackupPolicyInvalid)
	}
	if m.Retention.KeepCount < 1 {
		return BackupPolicyManifest{}, fmt.Errorf("%w: keep_count=%d must be >= 1", ErrBackupPolicyInvalid, m.Retention.KeepCount)
	}
	if m.Retention.MaxAgeHours < 0 {
		return BackupPolicyManifest{}, fmt.Errorf("%w: max_age_hours=%v must be >= 0", ErrBackupPolicyInvalid, m.Retention.MaxAgeHours)
	}
	if !m.Retention.VerifyLatest {
		return BackupPolicyManifest{}, fmt.Errorf("%w: verify_latest must be true", ErrBackupPolicyInvalid)
	}
	prefix := m.Naming.BackupPrefix
	if prefix == "" || strings.ContainsAny(prefix, `/\`) || strings.Contains(prefix, "..") {
		return BackupPolicyManifest{}, fmt.Errorf("%w: unsafe backup_prefix %q", ErrBackupPolicyInvalid, prefix)
	}
	if strings.TrimSpace(m.Naming.DateLayout) == "" {
		return BackupPolicyManifest{}, fmt.Errorf("%w: empty date_layout", ErrBackupPolicyInvalid)
	}
	if len(m.Naming.Patterns) == 0 {
		return BackupPolicyManifest{}, fmt.Errorf("%w: empty patterns", ErrBackupPolicyInvalid)
	}
	if m.Rollback.DisableEnv == "" {
		m.Rollback.DisableEnv = defaultDisableEnv
	}
	if m.Rollback.PolicyEnv == "" {
		m.Rollback.PolicyEnv = defaultPolicyEnv
	}
	return m, nil
}

func normalizeBackupRevision(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		for _, env := range []string{"BRIDGE_BUILD_COMMIT", "BRIDGE_REVISION", "GIT_COMMIT"} {
			if v := strings.TrimSpace(os.Getenv(env)); v != "" {
				raw = v
				break
			}
		}
	}
	if raw == "" {
		raw = "dev"
	}
	var b strings.Builder
	for _, r := range strings.ToLower(raw) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			if b.Len() == 7 {
				break
			}
		}
	}
	if b.Len() == 0 {
		return "dev"
	}
	return b.String()
}

func backupNameMatches(base, name string, patterns []string) bool {
	if name == base || name == "" {
		return false
	}
	if !strings.HasPrefix(name, base) {
		return false
	}
	for _, pat := range patterns {
		if pat != "" && strings.Contains(name, pat) {
			return true
		}
	}
	return false
}

func scanBackupCandidates(dir, base string, patterns []string) ([]backupCandidate, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []backupCandidate
	for _, entry := range entries {
		name := entry.Name()
		if !backupNameMatches(base, name, patterns) {
			continue
		}
		path := filepath.Join(dir, name)
		info, err := os.Lstat(path)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			continue
		}
		out = append(out, backupCandidate{
			path: path, name: name, size: info.Size(),
			mtime: info.ModTime(), info: info,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].mtime.Equal(out[j].mtime) {
			return out[i].mtime.After(out[j].mtime)
		}
		return out[i].name > out[j].name
	})
	return out, nil
}

func acquireBackupLock(ctx context.Context, dbAbs string, timeout time.Duration) (*os.File, error) {
	lockPath := dbAbs + backupLockSuffix
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open backup lock %s: %w", lockPath, err)
	}
	if timeout < 0 {
		ok, err := fslock.TryLock(f, true)
		if err != nil || !ok {
			_ = f.Close()
			if err != nil {
				return nil, fmt.Errorf("lock backup %s: %w", lockPath, err)
			}
			return nil, fmt.Errorf("%w: %s", ErrBackupLockBusy, lockPath)
		}
		return f, nil
	}
	if timeout == 0 {
		timeout = defaultLockTimeout
	}
	lockCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := fslock.LockContext(lockCtx, f, true); err != nil {
		_ = f.Close()
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) {
			return nil, fmt.Errorf("%w: %s: %v", ErrBackupLockBusy, lockPath, err)
		}
		return nil, fmt.Errorf("lock backup %s: %w", lockPath, err)
	}
	return f, nil
}

func releaseBackupLock(f *os.File) {
	if f == nil {
		return
	}
	_ = fslock.Unlock(f)
	_ = f.Close()
}

func backupCompressEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(BackupCompressEnv))) {
	case "0", "false", "no", "off", "disabled":
		return false
	default:
		return true
	}
}

// compressBackupFile streams src through zstd into dst (created 0600, must
// not exist). Concurrency 1 bounds memory on the small control plane.
func compressBackupFile(src, dst string) (int64, error) {
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, err
	}
	enc, err := zstd.NewWriter(out,
		zstd.WithEncoderLevel(zstd.SpeedBetterCompression),
		zstd.WithEncoderConcurrency(1))
	if err != nil {
		_ = out.Close()
		return 0, err
	}
	if _, err := io.Copy(enc, in); err != nil {
		_ = enc.Close()
		_ = out.Close()
		return 0, fmt.Errorf("zstd compress backup: %w", err)
	}
	if err := enc.Close(); err != nil {
		_ = out.Close()
		return 0, fmt.Errorf("zstd finish backup: %w", err)
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return 0, err
	}
	if err := out.Close(); err != nil {
		return 0, err
	}
	info, err := os.Stat(dst)
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

// decompressBackupFile streams a .zst backup into dst (created 0600, must
// not exist) and returns the plain size.
func decompressBackupFile(src, dst string) (int64, error) {
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	dec, err := zstd.NewReader(in, zstd.WithDecoderConcurrency(1), zstd.WithDecoderLowmem(true))
	if err != nil {
		return 0, fmt.Errorf("%w: zstd open %s: %v", ErrBackupCorrupt, src, err)
	}
	defer dec.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(out, dec)
	if err != nil {
		_ = out.Close()
		return 0, fmt.Errorf("%w: zstd decompress %s: %v", ErrBackupCorrupt, src, err)
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return 0, err
	}
	if err := out.Close(); err != nil {
		return 0, err
	}
	return n, nil
}

// verifyBackupFile verifies a plain or .zst backup. A .zst backup is
// decompressed to a hidden scratch file beside it (name matches no
// retention pattern) and the plain image must pass integrity_check; the
// returned size is the on-disk (compressed) size.
func verifyBackupFile(ctx context.Context, path string) (int64, error) {
	if !strings.HasSuffix(path, backupZstdSuffix) {
		return verifyPlainBackupFile(ctx, path)
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return 0, err
	}
	info, err := os.Lstat(abs)
	if err != nil {
		return 0, fmt.Errorf("%w: stat %s: %v", ErrBackupCorrupt, path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return 0, fmt.Errorf("%w: not a regular file: %s", ErrBackupCorrupt, path)
	}
	if info.Size() == 0 {
		return 0, fmt.Errorf("%w: empty file: %s", ErrBackupCorrupt, path)
	}
	scratch, err := os.CreateTemp(filepath.Dir(abs), ".backup-verify-*.tmp")
	if err != nil {
		return 0, err
	}
	scratchPath := scratch.Name()
	_ = scratch.Close()
	_ = os.Remove(scratchPath) // decompress creates O_EXCL
	defer func() { _ = os.Remove(scratchPath) }()
	if _, err := decompressBackupFile(abs, scratchPath); err != nil {
		return 0, err
	}
	if _, err := verifyPlainBackupFile(ctx, scratchPath); err != nil {
		return 0, err
	}
	return info.Size(), nil
}

func verifyPlainBackupFile(ctx context.Context, path string) (int64, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return 0, err
	}
	info, err := os.Lstat(abs)
	if err != nil {
		return 0, fmt.Errorf("%w: stat %s: %v", ErrBackupCorrupt, path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return 0, fmt.Errorf("%w: not a regular file: %s", ErrBackupCorrupt, path)
	}
	if info.Size() == 0 {
		return 0, fmt.Errorf("%w: empty file: %s", ErrBackupCorrupt, path)
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(abs)}
	q := u.Query()
	q.Set("mode", "ro")
	q.Set("immutable", "1")
	q.Add("_pragma", "busy_timeout(2000)")
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return 0, fmt.Errorf("%w: open %s: %v", ErrBackupCorrupt, path, err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	rows, err := db.QueryContext(ctx, `PRAGMA integrity_check`)
	if err != nil {
		return 0, fmt.Errorf("%w: integrity_check %s: %v", ErrBackupCorrupt, path, err)
	}
	defer rows.Close()
	count := 0
	first := ""
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			return 0, fmt.Errorf("%w: integrity_check scan %s: %v", ErrBackupCorrupt, path, err)
		}
		if count == 0 {
			first = line
		}
		count++
	}
	if err := rows.Err(); err != nil {
		return 0, fmt.Errorf("%w: integrity_check rows %s: %v", ErrBackupCorrupt, path, err)
	}
	if count != 1 || !strings.EqualFold(strings.TrimSpace(first), "ok") {
		return 0, fmt.Errorf("%w: integrity_check %s: %q (%d rows)", ErrBackupCorrupt, path, first, count)
	}
	return info.Size(), nil
}

func safeRemoveBackup(dbAbs string, c backupCandidate) error {
	dir := filepath.Dir(dbAbs)
	clean := filepath.Clean(c.path)
	if filepath.Dir(clean) != dir || filepath.Base(clean) != c.name || clean == dbAbs {
		return fmt.Errorf("%w: unsafe candidate path %s", ErrBackupCorrupt, c.path)
	}
	cur, err := os.Lstat(clean)
	if err != nil {
		return fmt.Errorf("stat candidate %s: %w", clean, err)
	}
	if cur.Mode()&os.ModeSymlink != 0 || !cur.Mode().IsRegular() {
		return fmt.Errorf("%w: candidate no longer regular: %s", ErrBackupCorrupt, clean)
	}
	if !os.SameFile(c.info, cur) {
		return fmt.Errorf("%w: %s", ErrBackupChanged, clean)
	}
	if err := os.Remove(clean); err != nil {
		return fmt.Errorf("remove backup %s: %w", clean, err)
	}
	return nil
}

func syncFile(path string) error {
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

func syncDir(path string) {
	d, err := os.Open(path)
	if err != nil {
		return
	}
	defer d.Close()
	_ = d.Sync()
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func writeBackupRetentionState(statePath string, res BackupRetentionResult) error {
	if statePath == "" {
		if res.DBPath == "" {
			return nil
		}
		statePath = res.DBPath + backupStateSuffix
	}
	raw, err := json.MarshalIndent(res, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	dir := filepath.Dir(statePath)
	tmp, err := os.CreateTemp(dir, ".backup-retention-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, statePath); err != nil {
		return err
	}
	cleanup = false
	syncDir(dir)
	return nil
}

func emitBackupRetention(res BackupRetentionResult, logf func(string, ...any), statePath string) {
	if logf == nil {
		logf = log.Printf
	}
	raw, _ := json.Marshal(res)
	logf("%s %s", backupRetentionLogMark, raw)
	if res.Status == "noop" || res.Status == "disabled" || res.Candidates == 0 {
		return
	}
	if err := writeBackupRetentionState(statePath, res); err != nil {
		logf("%s-state-error error=%q", backupRetentionLogMark, err.Error())
	}
}

func chooseBackupPath(dir, base string, manifest BackupPolicyManifest, rev string, now time.Time, suffix string) string {
	prefix := manifest.Naming.BackupPrefix
	layout := manifest.Naming.DateLayout
	stem := filepath.Join(dir, base+prefix+rev+"-"+now.Format(layout))
	candidate := stem + suffix
	for i := 2; ; i++ {
		if _, err := os.Lstat(candidate); os.IsNotExist(err) {
			return candidate
		}
		candidate = stem + "-" + strconv.Itoa(i) + suffix
	}
}

func vacuumInto(ctx context.Context, dbAbs, outAbs string) error {
	if _, err := os.Lstat(outAbs); err == nil {
		return fmt.Errorf("backup temp already exists: %s", outAbs)
	} else if !os.IsNotExist(err) {
		return err
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(dbAbs)}
	q := u.Query()
	q.Set("mode", "rw")
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "journal_size_limit(33554432)")
	q.Add("_pragma", "wal_autocheckpoint(1000)")
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return fmt.Errorf("open source db for backup: %w", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		return fmt.Errorf("ping source db for backup: %w", err)
	}
	quoted := strings.ReplaceAll(outAbs, "'", "''")
	if _, err := db.ExecContext(ctx, "VACUUM INTO '"+quoted+"'"); err != nil {
		return fmt.Errorf("vacuum into backup: %w", err)
	}
	return nil
}

// CreateBackup writes a consistent single-file SQLite backup beside the live
// DB using the production naming rule
// <db>.bak-pre<sha7>-<YYYYMMDD>.zst (zstd-compressed; the event tables are
// ~91% of the DB and compress to a fraction of the plain 966MB .bak),
// verifies the published artifact by decompressing it and running
// integrity_check, and then triggers retention cleanup on the same path
// while still holding the backup lock. The newest verified backup is never
// deleted. BRIDGE_DB_BACKUP_COMPRESS=0 rolls back to plain backups.
// RestoreBackup is the matching restore path for both formats.
func CreateBackup(ctx context.Context, opts BackupOptions) (BackupResult, error) {
	res := BackupResult{}
	if strings.TrimSpace(opts.DBPath) == "" {
		return res, fmt.Errorf("%w: empty db path", ErrBackupPolicyInvalid)
	}
	dbAbs, err := filepath.Abs(opts.DBPath)
	if err != nil {
		return res, fmt.Errorf("resolve db path: %w", err)
	}
	info, err := os.Stat(dbAbs)
	if err != nil {
		return res, fmt.Errorf("source db unavailable: %w", err)
	}
	if info.IsDir() {
		return res, fmt.Errorf("source db is a directory: %s", dbAbs)
	}
	manifest, err := LoadBackupPolicy(opts.PolicyPath)
	if err != nil {
		return res, err
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	rev := normalizeBackupRevision(opts.Revision)
	dir := filepath.Dir(dbAbs)
	base := filepath.Base(dbAbs)

	lock, err := acquireBackupLock(ctx, dbAbs, 0)
	if err != nil {
		return res, err
	}
	defer releaseBackupLock(lock)

	tmp := filepath.Join(dir, "."+base+backupTempMarker+
		strconv.FormatInt(time.Now().UnixNano(), 10)+"-"+strconv.Itoa(os.Getpid()))
	defer func() { _ = os.Remove(tmp) }()
	if err := vacuumInto(ctx, dbAbs, tmp); err != nil {
		return res, err
	}
	if err := syncFile(tmp); err != nil {
		return res, fmt.Errorf("fsync backup temp: %w", err)
	}
	plainSize, err := verifyPlainBackupFile(ctx, tmp)
	if err != nil {
		return res, err
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		return res, fmt.Errorf("chmod backup temp: %w", err)
	}

	// Publish the compressed artifact when enabled. The .zst temp is
	// round-trip verified (decompress + integrity_check) before linking so
	// a published backup is proven restorable, not just written.
	publish := tmp
	suffix := ""
	compressed := backupCompressEnabled()
	size := plainSize
	if compressed {
		tmpZ := tmp + backupZstdSuffix
		defer func() { _ = os.Remove(tmpZ) }()
		if _, err := compressBackupFile(tmp, tmpZ); err != nil {
			return res, fmt.Errorf("compress backup: %w", err)
		}
		zsize, err := verifyBackupFile(ctx, tmpZ)
		if err != nil {
			return res, err
		}
		publish = tmpZ
		suffix = backupZstdSuffix
		size = zsize
	}

	var target string
	for attempt := 0; attempt < 16; attempt++ {
		target = chooseBackupPath(dir, base, manifest, rev, now, suffix)
		if err := os.Link(publish, target); err != nil {
			if os.IsExist(err) {
				continue
			}
			return res, fmt.Errorf("publish backup %s: %w", target, err)
		}
		break
	}
	if target == "" {
		return res, fmt.Errorf("could not choose unique backup path in %s", dir)
	}
	if err := os.Remove(publish); err != nil && !os.IsNotExist(err) {
		// The target hard link is already durable; a leftover temp is hidden
		// from retention patterns and harmless, but report it.
		return res, fmt.Errorf("remove backup temp: %w", err)
	}
	syncDir(dir)
	sha, err := fileSHA256(target)
	if err != nil {
		return res, fmt.Errorf("hash backup %s: %w", target, err)
	}
	res = BackupResult{Path: target, Size: size, Compressed: compressed,
		UncompressedSize: plainSize, SHA256: sha, Revision: rev}
	if opts.DisablePrune {
		res.Retention = BackupRetentionResult{
			Status: "disabled", Mode: "disabled", DBPath: dbAbs, Dir: dir,
			PolicySchema: manifest.Schema, PolicyRevision: manifest.Revision,
			KeepCount: manifest.Retention.KeepCount, MaxAgeHours: manifest.Retention.MaxAgeHours,
			At: now.Format(time.RFC3339),
		}
		return res, nil
	}
	pr, perr := pruneCandidatesLocked(ctx, dbAbs, manifest, opts.PruneDryRun, now, opts.Logf, opts.StatePath)
	res.Retention = pr
	if perr != nil {
		return res, fmt.Errorf("backup written to %s but retention failed (%s): %w",
			target, pr.FailureClass, perr)
	}
	return res, nil
}

// RestoreBackup materializes a plain or .zst backup at destPath: decompress
// (or copy) to a hidden temp beside the destination, verify with
// integrity_check, then hard-link into place. It refuses to clobber an
// existing destination, so restoring over a live DB is always an explicit
// operator move after this returns. Returns the restored plain size.
func RestoreBackup(ctx context.Context, backupPath, destPath string) (int64, error) {
	if strings.TrimSpace(backupPath) == "" || strings.TrimSpace(destPath) == "" {
		return 0, fmt.Errorf("%w: empty backup or destination path", ErrBackupPolicyInvalid)
	}
	srcAbs, err := filepath.Abs(backupPath)
	if err != nil {
		return 0, err
	}
	destAbs, err := filepath.Abs(destPath)
	if err != nil {
		return 0, err
	}
	if srcAbs == destAbs {
		return 0, fmt.Errorf("%w: restore destination equals backup %s", ErrBackupPolicyInvalid, destAbs)
	}
	if _, err := os.Lstat(destAbs); err == nil {
		return 0, fmt.Errorf("restore destination already exists: %s", destAbs)
	} else if !os.IsNotExist(err) {
		return 0, err
	}
	info, err := os.Lstat(srcAbs)
	if err != nil {
		return 0, fmt.Errorf("%w: stat %s: %v", ErrBackupCorrupt, backupPath, err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() == 0 {
		return 0, fmt.Errorf("%w: not a regular non-empty backup: %s", ErrBackupCorrupt, backupPath)
	}
	dir := filepath.Dir(destAbs)
	tmpFile, err := os.CreateTemp(dir, ".backup-restore-*.tmp")
	if err != nil {
		return 0, err
	}
	tmp := tmpFile.Name()
	_ = tmpFile.Close()
	_ = os.Remove(tmp) // writers below create O_EXCL
	defer func() { _ = os.Remove(tmp) }()
	var plainSize int64
	if strings.HasSuffix(srcAbs, backupZstdSuffix) {
		plainSize, err = decompressBackupFile(srcAbs, tmp)
		if err != nil {
			return 0, err
		}
	} else {
		plainSize, err = copyBackupFile(srcAbs, tmp)
		if err != nil {
			return 0, err
		}
	}
	if _, err := verifyPlainBackupFile(ctx, tmp); err != nil {
		return 0, err
	}
	if err := os.Link(tmp, destAbs); err != nil {
		return 0, fmt.Errorf("publish restored backup %s: %w", destAbs, err)
	}
	_ = os.Remove(tmp)
	syncDir(dir)
	return plainSize, nil
}

func copyBackupFile(src, dst string) (int64, error) {
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, err
	}
	n, err := io.Copy(out, in)
	if err != nil {
		_ = out.Close()
		return 0, err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return 0, err
	}
	if err := out.Close(); err != nil {
		return 0, err
	}
	return n, nil
}

// PruneBackups scans backups for one DB family beside DBPath, verifies the
// newest backup's integrity, then deletes older backups beyond keep_count or
// older than max_age_hours. DryRun lists candidates without deleting.
func PruneBackups(ctx context.Context, opts PruneOptions) (BackupRetentionResult, error) {
	now := opts.Now
	if now.IsZero() {
		now = time.Now().UTC()
	}
	res := BackupRetentionResult{
		DBPath: opts.DBPath, Mode: "apply", At: now.Format(time.RFC3339),
	}
	if envTruthy(os.Getenv(defaultDisableEnv)) {
		res.Status = "disabled"
		res.Mode = "disabled"
		emitBackupRetention(res, opts.Logf, opts.StatePath)
		return res, nil
	}
	if strings.TrimSpace(opts.DBPath) == "" {
		err := fmt.Errorf("%w: empty db path", ErrBackupPolicyInvalid)
		res.Status = "failed"
		res.FailureClass = ClassifyBackupFailure(err)
		res.Error = err.Error()
		emitBackupRetention(res, opts.Logf, opts.StatePath)
		return res, err
	}
	dbAbs, err := filepath.Abs(opts.DBPath)
	if err != nil {
		res.Status = "failed"
		res.FailureClass = ClassifyBackupFailure(err)
		res.Error = err.Error()
		emitBackupRetention(res, opts.Logf, opts.StatePath)
		return res, err
	}
	dir := filepath.Dir(dbAbs)
	base := filepath.Base(dbAbs)
	res.DBPath = dbAbs
	res.Dir = dir

	manifest, err := LoadBackupPolicy(opts.PolicyPath)
	if err != nil {
		res.Status = "failed"
		res.FailureClass = ClassifyBackupFailure(err)
		res.Error = err.Error()
		emitBackupRetention(res, opts.Logf, opts.StatePath)
		return res, err
	}
	res.PolicySchema = manifest.Schema
	res.PolicyRevision = manifest.Revision
	res.KeepCount = manifest.Retention.KeepCount
	res.MaxAgeHours = manifest.Retention.MaxAgeHours
	if envTruthy(os.Getenv(manifest.Rollback.DisableEnv)) {
		res.Status = "disabled"
		res.Mode = "disabled"
		emitBackupRetention(res, opts.Logf, opts.StatePath)
		return res, nil
	}
	if opts.DryRun {
		res.Mode = "dry-run"
	}

	candidates, err := scanBackupCandidates(dir, base, manifest.Naming.Patterns)
	if err != nil {
		res.Status = "failed"
		res.FailureClass = ClassifyBackupFailure(err)
		res.Error = err.Error()
		emitBackupRetention(res, opts.Logf, opts.StatePath)
		return res, err
	}
	if len(candidates) == 0 {
		res.Status = "noop"
		emitBackupRetention(res, opts.Logf, opts.StatePath)
		return res, nil
	}

	lock, err := acquireBackupLock(ctx, dbAbs, opts.LockTimeout)
	if err != nil {
		res.Status = "failed"
		res.FailureClass = ClassifyBackupFailure(err)
		res.Error = err.Error()
		emitBackupRetention(res, opts.Logf, opts.StatePath)
		return res, err
	}
	defer releaseBackupLock(lock)
	return pruneCandidatesLocked(ctx, dbAbs, manifest, opts.DryRun, now, opts.Logf, opts.StatePath)
}

// pruneCandidatesLocked expects the per-DB backup lock to be held. It rescans
// under the lock so concurrent backup writers cannot race cleanup.
func pruneCandidatesLocked(ctx context.Context, dbAbs string, manifest BackupPolicyManifest, dryRun bool, now time.Time, logf func(string, ...any), statePath string) (BackupRetentionResult, error) {
	dir := filepath.Dir(dbAbs)
	base := filepath.Base(dbAbs)
	mode := "apply"
	if dryRun {
		mode = "dry-run"
	}
	res := BackupRetentionResult{
		Status: mode, Mode: mode, DBPath: dbAbs, Dir: dir,
		PolicySchema: manifest.Schema, PolicyRevision: manifest.Revision,
		KeepCount: manifest.Retention.KeepCount, MaxAgeHours: manifest.Retention.MaxAgeHours,
		At: now.Format(time.RFC3339),
	}
	candidates, err := scanBackupCandidates(dir, base, manifest.Naming.Patterns)
	if err != nil {
		res.Status = "failed"
		res.FailureClass = ClassifyBackupFailure(err)
		res.Error = err.Error()
		emitBackupRetention(res, logf, statePath)
		return res, err
	}
	if len(candidates) == 0 {
		res.Status = "noop"
		emitBackupRetention(res, logf, statePath)
		return res, nil
	}
	res.Candidates = len(candidates)
	newest := candidates[0]
	res.Newest = newest.path
	res.NewestSize = newest.size

	// Mandatory fail-closed verification: never delete anything unless the
	// newest backup is readable and passes SQLite integrity_check.
	if manifest.Retention.VerifyLatest {
		size, verr := verifyBackupFile(ctx, newest.path)
		if verr != nil {
			res.Status = "failed"
			res.FailureClass = ClassifyBackupFailure(verr)
			res.Error = verr.Error()
			res.Kept = len(candidates)
			for _, c := range candidates {
				res.KeptPaths = append(res.KeptPaths, c.path)
			}
			emitBackupRetention(res, logf, statePath)
			return res, fmt.Errorf("newest backup verification failed: %w", verr)
		}
		res.NewestVerified = true
		res.NewestSize = size
	}

	maxAge := time.Duration(manifest.Retention.MaxAgeHours * float64(time.Hour))
	var firstErr error
	for i, c := range candidates {
		reason := ""
		if i > 0 {
			age := now.Sub(c.mtime)
			if age < 0 {
				age = 0
			}
			if i >= manifest.Retention.KeepCount {
				reason = "count"
			} else if maxAge > 0 && age > maxAge {
				reason = "age"
			}
		}
		if reason == "" {
			res.KeptPaths = append(res.KeptPaths, c.path)
			continue
		}
		if dryRun {
			res.WouldDelete++
			continue
		}
		if err := safeRemoveBackup(dbAbs, c); err != nil {
			if firstErr == nil {
				firstErr = err
				res.FailureClass = ClassifyBackupFailure(err)
				res.Error = err.Error()
			}
			res.KeptPaths = append(res.KeptPaths, c.path)
			continue
		}
		res.Deleted++
		res.DeletedBytes += c.size
		res.DeletedPaths = append(res.DeletedPaths, c.path)
	}
	if dryRun {
		res.Kept = len(candidates) - res.WouldDelete
	} else {
		res.Kept = len(candidates) - res.Deleted
		if firstErr != nil {
			res.Status = "failed"
		} else {
			res.Status = "ok"
		}
		if res.Deleted > 0 {
			syncDir(dir)
		}
	}
	emitBackupRetention(res, logf, statePath)
	return res, firstErr
}

// RunStartupBackupRetention is the bounded, non-fatal hook used by long-lived
// services right after opening the unified DB. A busy backup lock is reported
// as transient and skipped rather than blocking service startup.
func RunStartupBackupRetention(ctx context.Context, dbPath string) (BackupRetentionResult, error) {
	return PruneBackups(ctx, PruneOptions{DBPath: dbPath, LockTimeout: 2 * time.Second})
}
