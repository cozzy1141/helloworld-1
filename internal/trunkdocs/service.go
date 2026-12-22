package trunkdocs

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/fslock"
)

// IndexState is the persisted debounce/SLA state for one INDEX.md.
type IndexState struct {
	IndexPath   string        `json:"index_path"`
	Hash        string        `json:"hash"`
	DocCount    int           `json:"doc_count"`
	GeneratedAt time.Time     `json:"generated_at"`
	Lag         time.Duration `json:"lag"`
}

// IndexStore persists index state and the lag metric. Both are optional: with
// no store the indexer still writes files, it just cannot prove SLA history.
type IndexStore interface {
	LoadIndexState(ctx context.Context, indexPath string) (IndexState, bool, error)
	SaveIndexState(ctx context.Context, st IndexState) error
	RecordMetric(ctx context.Context, at time.Time, metric string, value float64, unit string, labels map[string]string) error
}

// SQLIndexStore uses docs_index_state plus the existing metrics_samples table.
type SQLIndexStore struct {
	DB *sql.DB
}

func (s *SQLIndexStore) LoadIndexState(ctx context.Context, indexPath string) (IndexState, bool, error) {
	var st IndexState
	var genMS, lagMS int64
	err := s.DB.QueryRowContext(ctx,
		`SELECT content_sha256,doc_count,generated_at_ms,lag_ms FROM docs_index_state WHERE index_path=?`, indexPath).
		Scan(&st.Hash, &st.DocCount, &genMS, &lagMS)
	if errors.Is(err, sql.ErrNoRows) {
		return st, false, nil
	}
	if err != nil {
		return st, false, err
	}
	st.IndexPath = indexPath
	st.GeneratedAt = time.UnixMilli(genMS).UTC()
	st.Lag = time.Duration(lagMS) * time.Millisecond
	return st, true, nil
}

func (s *SQLIndexStore) SaveIndexState(ctx context.Context, st IndexState) error {
	_, err := s.DB.ExecContext(ctx,
		`INSERT INTO docs_index_state(index_path,content_sha256,doc_count,generated_at_ms,lag_ms)
		 VALUES(?,?,?,?,?)
		 ON CONFLICT(index_path) DO UPDATE SET
		   content_sha256=excluded.content_sha256, doc_count=excluded.doc_count,
		   generated_at_ms=excluded.generated_at_ms, lag_ms=excluded.lag_ms`,
		st.IndexPath, st.Hash, st.DocCount, st.GeneratedAt.UnixMilli(), st.Lag.Milliseconds())
	return err
}

func (s *SQLIndexStore) RecordMetric(ctx context.Context, at time.Time, metric string, value float64, unit string, labels map[string]string) error {
	if labels == nil {
		labels = map[string]string{}
	}
	raw, err := json.Marshal(labels)
	if err != nil {
		return err
	}
	_, err = s.DB.ExecContext(ctx,
		`INSERT OR IGNORE INTO metrics_samples(observed_at,source,subject,metric,value,unit,labels_json)
		 VALUES(?,?,?,?,?,?,?)`,
		at.UTC().UnixMilli(), "bridge", "docs-indexer", metric, value, unit, string(raw))
	return err
}

// IndexResult is one index file's outcome.
type IndexResult struct {
	IndexPath string        `json:"index_path"`
	Hash      string        `json:"hash"`
	Bytes     int           `json:"bytes"`
	Docs      int           `json:"docs"`
	Problems  int           `json:"problems"`
	Written   bool          `json:"written"`
	Debounced bool          `json:"debounced"`
	Lag       time.Duration `json:"lag"`
}

// IndexRun is the complete evidence of one index pass.
type IndexRun struct {
	Results  []IndexResult `json:"results"`
	Latest   time.Time     `json:"latest_source_mtime"`
	Lag      time.Duration `json:"lag"`
	OverSLA  bool          `json:"over_sla"`
	ScanTime time.Duration `json:"scan_time"`
}

// Indexer is the single writer of INDEX.md files.
type Indexer struct {
	Root       string
	Dirs       []string
	Store      IndexStore
	Numbers    NumberStore
	LockPath   string
	Now        func() time.Time
	Debounce   time.Duration
	MaxLag     time.Duration // SLA, default 15m; reported, never silently waived
	MaxDocSize int64
}

func (ix *Indexer) now() time.Time {
	if ix.Now != nil {
		return ix.Now().UTC()
	}
	return time.Now().UTC()
}

// DefaultLockPath keeps the writer lock outside the worktree so a docs lane
// never sees an untracked lock file.
func DefaultLockPath() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_DOCS_INDEX_LOCK")); v != "" {
		return v
	}
	state := strings.TrimSpace(os.Getenv("BRIDGE_STATE_DIR"))
	if state == "" {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			state = filepath.Join(home, ".local", "state", "bridge")
		} else {
			state = filepath.Join(os.TempDir(), "bridge-state")
		}
	}
	return filepath.Join(state, "docs-index.lock")
}

// RunOnce scans, renders and (only on a content change) atomically replaces
// each INDEX.md. The file lock makes this the single writer across processes;
// identical content is a debounced no-op.
func (ix *Indexer) RunOnce(ctx context.Context) (IndexRun, error) {
	if ix.Root == "" {
		return IndexRun{}, errors.New("trunkdocs: indexer root is required")
	}
	lockPath := ix.LockPath
	if lockPath == "" {
		lockPath = DefaultLockPath()
	}
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o700); err != nil {
		return IndexRun{}, err
	}
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return IndexRun{}, err
	}
	defer lockFile.Close()
	if err := fslock.Lock(lockFile, true); err != nil {
		return IndexRun{}, err
	}
	defer fslock.Unlock(lockFile)

	start := ix.now()
	res, err := Scan(ix.Root, ix.Dirs)
	if err != nil {
		return IndexRun{}, err
	}
	if ix.Numbers != nil {
		// The DB is the numbering authority: a document that does not own its
		// number is reported as a problem and never enters the index.
		kept := res.Entries[:0]
		for _, e := range res.Entries {
			if e.FM.Kind == KindADR || e.FM.Kind == KindRFC {
				if err := ix.Numbers.Claim(ctx, e.FM.Kind, e.FM.Number, e.Path); err != nil {
					res.Problems = append(res.Problems, Problem{Path: e.Path, Reason: err.Error()})
					continue
				}
			}
			kept = append(kept, e)
		}
		res.Entries = kept
	}
	run := IndexRun{Latest: res.LatestMod, ScanTime: ix.now().Sub(start)}
	if !res.LatestMod.IsZero() {
		run.Lag = ix.now().Sub(res.LatestMod)
		if run.Lag < 0 {
			run.Lag = 0
		}
	}
	sla := ix.MaxLag
	if sla <= 0 {
		sla = 15 * time.Minute
	}
	run.OverSLA = run.Lag > sla

	dirs := res.Dirs
	sort.Strings(dirs)
	for _, dir := range dirs {
		dir = path.Clean(dir)
		indexPath := path.Join(dir, IndexFile)
		content := RenderIndex(dir, res)
		hash := IndexHash(content)
		docs, problems := 0, 0
		for _, e := range res.Entries {
			if path.Dir(e.Path) == dir {
				docs++
			}
		}
		for _, p := range res.Problems {
			if path.Dir(p.Path) == dir {
				problems++
			}
		}
		rr := IndexResult{IndexPath: indexPath, Hash: hash, Bytes: len(content), Docs: docs, Problems: problems, Lag: run.Lag}
		abs := filepath.Join(ix.Root, filepath.FromSlash(indexPath))
		existing, readErr := os.ReadFile(abs)
		fileSame := readErr == nil && IndexHash(existing) == hash
		stateSame := false
		if ix.Store != nil {
			st, ok, err := ix.Store.LoadIndexState(ctx, indexPath)
			if err != nil {
				return run, err
			}
			stateSame = ok && st.Hash == hash
		}
		if fileSame && (ix.Store == nil || stateSame) {
			rr.Debounced = true
		} else {
			if err := writeFileAtomic(abs, content); err != nil {
				return run, err
			}
			rr.Written = true
		}
		if ix.Store != nil {
			if err := ix.Store.SaveIndexState(ctx, IndexState{
				IndexPath: indexPath, Hash: hash, DocCount: docs,
				GeneratedAt: ix.now(), Lag: run.Lag,
			}); err != nil {
				return run, err
			}
			labels := map[string]string{"index": indexPath}
			_ = ix.Store.RecordMetric(ctx, ix.now(), "docs_index_lag_seconds", run.Lag.Seconds(), "s", labels)
			_ = ix.Store.RecordMetric(ctx, ix.now(), "docs_index_documents", float64(docs), "count", labels)
			_ = ix.Store.RecordMetric(ctx, ix.now(), "docs_index_problems", float64(problems), "count", labels)
			if run.OverSLA {
				_ = ix.Store.RecordMetric(ctx, ix.now(), "docs_index_lag_over_sla", 1, "bool", labels)
			}
		}
		run.Results = append(run.Results, rr)
	}
	return run, nil
}

// Watch polls for changes and applies a quiet-period debounce before each
// pass. It is the long-running form of RunOnce; the lock is still taken per
// pass so another process can run safely in between.
func (ix *Indexer) Watch(ctx context.Context, interval time.Duration) error {
	if interval <= 0 {
		interval = 2 * time.Second
	}
	debounce := ix.Debounce
	if debounce <= 0 {
		debounce = 2 * time.Second
	}
	var lastMod time.Time
	var lastChange time.Time
	for {
		res, err := Scan(ix.Root, ix.Dirs)
		if err != nil {
			return err
		}
		if res.LatestMod.After(lastMod) {
			lastMod = res.LatestMod
			lastChange = ix.now()
		}
		if !lastChange.IsZero() && ix.now().Sub(lastChange) >= debounce {
			if _, err := ix.RunOnce(ctx); err != nil {
				return err
			}
			lastChange = time.Time{}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(interval):
		}
	}
}

func writeFileAtomic(p string, data []byte) error {
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "."+filepath.Base(p)+".tmp-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if _, err := f.Write(data); err != nil {
		f.Close()
		return fmt.Errorf("trunkdocs: write %s: %w", p, err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}
