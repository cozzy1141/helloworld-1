// Package dbhub is the bridge-side SQLite store for the DB hub:
// keeper_tasks/envelopes/handles/blobs/evidence_events, single writer,
// per-op cbd_ grants, executor zero-read, audit fail-closed, 429
// backpressure without losing accepted batches, SQLITE_FULL rollback.
package dbhub

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"time"

	_ "modernc.org/sqlite"
)

var (
	ErrDenied       = errors.New("dbhub: denied")
	ErrBackpressure = errors.New("dbhub: backpressure 429")
	ErrFull         = errors.New("dbhub: sqlite full")
	ErrAudit        = errors.New("dbhub: audit failed")
	ErrTooLarge     = errors.New("dbhub: batch too large")
)

// Dialect is the thin storage seam. Only sqlite is implemented; PG is a
// trigger-line decision (single-writer throughput / multi-machine write),
// MySQL is explicitly not done.
type Dialect interface{ Name() string }

type sqliteDialect struct{}

func (sqliteDialect) Name() string { return "sqlite" }

func DialectFor(name string) (Dialect, error) {
	if name == "sqlite" {
		return sqliteDialect{}, nil
	}
	return nil, fmt.Errorf("dbhub: dialect %q not supported", name)
}

type Grant struct {
	Token string
	Ops   []string // append|read|admin
	Role  string   // keeper|broker|executor
}

// Authorize is per-op; executors are zero-read regardless of ops.
// Errors never carry the token (redaction).
func Authorize(g Grant, op string) error {
	if !strings.HasPrefix(g.Token, "cbd_") {
		return ErrDenied
	}
	if g.Role == "executor" && op != "append" {
		return ErrDenied
	}
	for _, o := range g.Ops {
		if o == op || o == "admin" {
			return nil
		}
	}
	return ErrDenied
}

type Row struct{ ID, Payload string }

type Batch struct {
	ID        string
	Tasks     []Row
	Envelopes []Row
	Handles   []Row
	Blobs     []Row
	Evidence  []Row
}

func (b Batch) rows() int {
	return len(b.Tasks) + len(b.Envelopes) + len(b.Handles) + len(b.Blobs) + len(b.Evidence)
}

type Result struct {
	Applied   int
	Cursor    int64
	Duplicate bool
}

type Options struct {
	MaxBatchRows int // 0 = 1000
	MaxQueue     int // 0 = 64, in-flight appends before 429
	Audit        func(event string) error
	Failpoint    func(stage string) error
}

type Metrics struct {
	AppendTotal          int64
	AppendLatencyMs      int64
	Backpressure429Total int64
	QueueDepth           int64
	SQLiteFullTotal      int64
	RestoreTotal         int64
}

type Store struct {
	db   *sql.DB
	opts Options
	sem  chan struct{}
	m    Metrics // counters via atomics on fields below
	appendTotal, latencyMs, bpTotal, fullTotal, restoreTotal atomic.Int64
}

var tables = []string{"keeper_tasks", "envelopes", "handles", "blobs", "evidence_events"}

func Open(path string, opts Options) (*Store, error) {
	if opts.MaxBatchRows <= 0 {
		opts.MaxBatchRows = 1000
	}
	if opts.MaxQueue <= 0 {
		opts.MaxQueue = 64
	}
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // single writer
	s := &Store{db: db, opts: opts, sem: make(chan struct{}, opts.MaxQueue)}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate() error {
	for _, tbl := range tables {
		if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS ` + tbl +
			` (id TEXT PRIMARY KEY, payload TEXT NOT NULL, batch_id TEXT, created_at INTEGER NOT NULL)`); err != nil {
			return err
		}
	}
	if _, err := s.db.Exec(`CREATE TABLE IF NOT EXISTS dbhub_batches
		(id TEXT PRIMARY KEY, cursor INTEGER NOT NULL, applied INTEGER NOT NULL)`); err != nil {
		return err
	}
	_, err := s.db.Exec(`INSERT OR IGNORE INTO evidence_events(id,payload,batch_id,created_at)
		VALUES('db_hub_migrated','db_hub_migrated','',?)`, time.Now().Unix())
	return err
}

func isFull(err error) bool {
	return err != nil && (errors.Is(err, ErrFull) ||
		strings.Contains(err.Error(), "database or disk is full") ||
		strings.Contains(err.Error(), "SQLITE_FULL"))
}

func (s *Store) AppendBatch(ctx context.Context, g Grant, b Batch) (Result, error) {
	if err := Authorize(g, "append"); err != nil {
		return Result{}, err
	}
	if b.rows() > s.opts.MaxBatchRows {
		return Result{}, ErrTooLarge
	}
	select {
	case s.sem <- struct{}{}:
	default:
		s.bpTotal.Add(1)
		s.noteEvidence("data_backpressure_429")
		return Result{}, ErrBackpressure
	}
	defer func() { <-s.sem }()
	start := time.Now()
	res, err := s.appendTx(ctx, b)
	s.latencyMs.Store(time.Since(start).Milliseconds())
	if err == nil && !res.Duplicate {
		s.appendTotal.Add(1)
	}
	return res, err
}

func (s *Store) appendTx(ctx context.Context, b Batch) (Result, error) {
	var cursor int64
	err := s.db.QueryRowContext(ctx, `SELECT cursor FROM dbhub_batches WHERE id=?`, b.ID).Scan(&cursor)
	if err == nil {
		return Result{Cursor: cursor, Duplicate: true}, nil
	}
	if s.opts.Audit != nil {
		if err := s.opts.Audit("data_append"); err != nil {
			return Result{}, ErrAudit // fail-closed: nothing written
		}
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback()
	groups := []struct {
		tbl  string
		rows []Row
	}{{"keeper_tasks", b.Tasks}, {"envelopes", b.Envelopes}, {"handles", b.Handles},
		{"blobs", b.Blobs}, {"evidence_events", b.Evidence}}
	applied := 0
	now := time.Now().Unix()
	for _, gr := range groups {
		for _, r := range gr.rows {
			if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO `+gr.tbl+
				`(id,payload,batch_id,created_at) VALUES(?,?,?,?)`, r.ID, r.Payload, b.ID, now); err != nil {
				if isFull(err) {
					s.fullTotal.Add(1)
					return Result{}, ErrFull
				}
				return Result{}, err
			}
			applied++
		}
	}
	if _, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO evidence_events(id,payload,batch_id,created_at)
		VALUES(?,?,?,?)`, "data_append_ok:"+b.ID, "data_append_ok", b.ID, now); err != nil {
		return Result{}, err
	}
	if s.opts.Failpoint != nil {
		if err := s.opts.Failpoint("before_commit"); err != nil {
			if isFull(err) {
				s.fullTotal.Add(1)
				return Result{}, ErrFull // rollback: no half write
			}
			return Result{}, err
		}
	}
	cur, err := tx.ExecContext(ctx, `INSERT INTO dbhub_batches(id,cursor,applied) VALUES(?,0,?)`, b.ID, applied)
	if err != nil {
		return Result{}, err
	}
	cursor, _ = cur.LastInsertId()
	if _, err := tx.ExecContext(ctx, `UPDATE dbhub_batches SET cursor=? WHERE id=?`, cursor, b.ID); err != nil {
		return Result{}, err
	}
	if err := tx.Commit(); err != nil {
		if isFull(err) {
			s.fullTotal.Add(1)
			return Result{}, ErrFull
		}
		return Result{}, err
	}
	return Result{Applied: applied, Cursor: cursor}, nil
}

func (s *Store) noteEvidence(keyword string) {
	_, _ = s.db.Exec(`INSERT INTO evidence_events(id,payload,batch_id,created_at) VALUES(?,?,?,?)`,
		fmt.Sprintf("%s:%d", keyword, time.Now().UnixNano()), keyword, "", time.Now().Unix())
}

func (s *Store) Counts(g Grant) (map[string]int, error) {
	if err := Authorize(g, "read"); err != nil {
		return nil, err
	}
	out := map[string]int{}
	for _, tbl := range tables {
		var n int
		if err := s.db.QueryRow(`SELECT COUNT(*) FROM ` + tbl).Scan(&n); err != nil {
			return nil, err
		}
		out[tbl] = n
	}
	return out, nil
}

func (s *Store) EvidenceKeywords(g Grant) ([]string, error) {
	if err := Authorize(g, "read"); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(`SELECT DISTINCT payload FROM evidence_events ORDER BY payload`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err == nil {
			out = append(out, p)
		}
	}
	return out, rows.Err()
}

// MarkRestored records a Litestream restore completion (S5).
func (s *Store) MarkRestored(g Grant) error {
	if err := Authorize(g, "admin"); err != nil {
		return err
	}
	s.noteEvidence("litestream_restore_ok")
	s.restoreTotal.Add(1)
	return nil
}

func (s *Store) Metrics() Metrics {
	return Metrics{
		AppendTotal:          s.appendTotal.Load(),
		AppendLatencyMs:      s.latencyMs.Load(),
		Backpressure429Total: s.bpTotal.Load(),
		QueueDepth:           int64(len(s.sem)),
		SQLiteFullTotal:      s.fullTotal.Load(),
		RestoreTotal:         s.restoreTotal.Load(),
	}
}
