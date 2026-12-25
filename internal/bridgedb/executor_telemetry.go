package bridgedb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/telemetry"
)

// ExecutorTelemetryRecord is one persisted executor memory telemetry
// observation. Snapshot keeps nullable measured values distinct from zero and
// carries source/synthetic metadata explicitly.
type ExecutorTelemetryRecord struct {
	Snapshot     telemetry.Snapshot `json:"snapshot"`
	ObservedAtMS int64              `json:"observed_at_ms"`
	HistoryID    int64              `json:"history_id,omitempty"`
}

var validTelemetrySources = map[string]bool{
	telemetry.SourceMeasured:       true,
	telemetry.SourceSynthetic:      true,
	telemetry.SourceLegacy:         true,
	telemetry.SourceProviderStatus: true,
	telemetry.SourceMissing:        true,
}

// UpsertExecutorTelemetry updates current state and appends one history row.
// observedAtMS is the control-plane receive time and must be > 0; capturedAt
// is the executor timestamp and remains nullable for missing/stale detection.
func (s *Store) UpsertExecutorTelemetry(ctx context.Context, snap telemetry.Snapshot, observedAtMS int64) (ExecutorTelemetryRecord, error) {
	if s.degraded != "" {
		return ExecutorTelemetryRecord{}, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	snap = telemetry.Normalize(snap)
	snap.Backend = strings.TrimSpace(snap.Backend)
	if snap.Backend == "" || len(snap.Backend) > 256 {
		return ExecutorTelemetryRecord{}, fmt.Errorf("%w: telemetry backend required", ErrInvalid)
	}
	if !validTelemetrySources[snap.Source] {
		return ExecutorTelemetryRecord{}, fmt.Errorf("%w: telemetry source %q", ErrInvalid, snap.Source)
	}
	now := s.nowMS()
	if observedAtMS <= 0 {
		observedAtMS = now
	}
	syn := boolInt(snap.Synthetic)
	source := snap.Source
	args := []any{
		snap.Backend, observedAtMS,
		nullableInt64(snap.CapturedAtMS), source, syn,
		nullableInt64(snap.MemTotalMB), nullableInt64(snap.MemAvailMB),
		nullableFloat64(snap.Load1), nullableInt64(snap.ACPSessions),
		nullableInt64(snap.EstimatedMemMB),
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return ExecutorTelemetryRecord{}, fmt.Errorf("bridgedb: begin executor telemetry: %w", err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO executor_telemetry_current(backend,observed_at_ms,captured_at_ms,source,synthetic,mem_total_mb,mem_avail_mb,load1,acp_sessions,estimated_mem_mb)
		 VALUES(?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(backend) DO UPDATE SET
		   observed_at_ms=excluded.observed_at_ms,
		   captured_at_ms=excluded.captured_at_ms,
		   source=excluded.source,
		   synthetic=excluded.synthetic,
		   mem_total_mb=excluded.mem_total_mb,
		   mem_avail_mb=excluded.mem_avail_mb,
		   load1=excluded.load1,
		   acp_sessions=excluded.acp_sessions,
		   estimated_mem_mb=excluded.estimated_mem_mb`,
		args...); err != nil {
		return ExecutorTelemetryRecord{}, fmt.Errorf("bridgedb: upsert executor telemetry: %w", err)
	}
	res, err := tx.ExecContext(ctx,
		`INSERT INTO executor_telemetry_history(backend,observed_at_ms,captured_at_ms,source,synthetic,mem_total_mb,mem_avail_mb,load1,acp_sessions,estimated_mem_mb)
		 VALUES(?,?,?,?,?,?,?,?,?,?)`, args...)
	if err != nil {
		return ExecutorTelemetryRecord{}, fmt.Errorf("bridgedb: append executor telemetry history: %w", err)
	}
	historyID, _ := res.LastInsertId()
	if err := tx.Commit(); err != nil {
		return ExecutorTelemetryRecord{}, fmt.Errorf("bridgedb: commit executor telemetry: %w", err)
	}
	return ExecutorTelemetryRecord{Snapshot: snap, ObservedAtMS: observedAtMS, HistoryID: historyID}, nil
}

// GetExecutorTelemetry returns the current row for one backend. Missing rows
// return ErrNotFound rather than a fabricated zero-valued snapshot.
func (s *Store) GetExecutorTelemetry(ctx context.Context, backend string) (ExecutorTelemetryRecord, error) {
	backend = strings.TrimSpace(backend)
	if backend == "" {
		return ExecutorTelemetryRecord{}, fmt.Errorf("%w: telemetry backend required", ErrInvalid)
	}
	row := s.db.QueryRowContext(ctx,
		`SELECT backend,observed_at_ms,captured_at_ms,source,synthetic,mem_total_mb,mem_avail_mb,load1,acp_sessions,estimated_mem_mb
		 FROM executor_telemetry_current WHERE backend=?`, backend)
	rec, err := scanExecutorTelemetry(row, false)
	if errors.Is(err, sql.ErrNoRows) {
		return ExecutorTelemetryRecord{}, ErrNotFound
	}
	return rec, err
}

// ListExecutorTelemetry returns all current executor telemetry rows.
func (s *Store) ListExecutorTelemetry(ctx context.Context) ([]ExecutorTelemetryRecord, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT backend,observed_at_ms,captured_at_ms,source,synthetic,mem_total_mb,mem_avail_mb,load1,acp_sessions,estimated_mem_mb
		 FROM executor_telemetry_current ORDER BY backend`)
	if err != nil {
		return nil, fmt.Errorf("bridgedb: list executor telemetry: %w", err)
	}
	defer rows.Close()
	var out []ExecutorTelemetryRecord
	for rows.Next() {
		rec, err := scanExecutorTelemetry(rows, false)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("bridgedb: iterate executor telemetry: %w", err)
	}
	return out, nil
}

// ListExecutorTelemetryHistory returns newest-first history rows for backend.
// limit <= 0 uses a default of 100.
func (s *Store) ListExecutorTelemetryHistory(ctx context.Context, backend string, limit int) ([]ExecutorTelemetryRecord, error) {
	backend = strings.TrimSpace(backend)
	if backend == "" {
		return nil, fmt.Errorf("%w: telemetry backend required", ErrInvalid)
	}
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT backend,observed_at_ms,captured_at_ms,source,synthetic,mem_total_mb,mem_avail_mb,load1,acp_sessions,estimated_mem_mb,history_id
		 FROM executor_telemetry_history WHERE backend=? ORDER BY history_id DESC LIMIT ?`, backend, limit)
	if err != nil {
		return nil, fmt.Errorf("bridgedb: list executor telemetry history: %w", err)
	}
	defer rows.Close()
	var out []ExecutorTelemetryRecord
	for rows.Next() {
		rec, err := scanExecutorTelemetry(rows, true)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("bridgedb: iterate executor telemetry history: %w", err)
	}
	return out, nil
}

func scanExecutorTelemetry(row interface{ Scan(...any) error }, withHistory bool) (ExecutorTelemetryRecord, error) {
	var (
		rec       ExecutorTelemetryRecord
		backend   string
		captured  sql.NullInt64
		source    string
		synthetic int
		memTotal  sql.NullInt64
		memAvail  sql.NullInt64
		load1     sql.NullFloat64
		sessions  sql.NullInt64
		estimated sql.NullInt64
		historyID sql.NullInt64
	)
	dest := []any{&backend, &rec.ObservedAtMS, &captured, &source, &synthetic,
		&memTotal, &memAvail, &load1, &sessions, &estimated}
	if withHistory {
		dest = append(dest, &historyID)
	}
	if err := row.Scan(dest...); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ExecutorTelemetryRecord{}, err
		}
		return ExecutorTelemetryRecord{}, fmt.Errorf("bridgedb: scan executor telemetry: %w", err)
	}
	rec.Snapshot = telemetry.Snapshot{
		Backend: backend, CapturedAtMS: int64Ptr(captured), Source: source,
		Synthetic: synthetic != 0, MemTotalMB: int64Ptr(memTotal),
		MemAvailMB: int64Ptr(memAvail), Load1: float64Ptr(load1),
		ACPSessions: int64Ptr(sessions), EstimatedMemMB: int64Ptr(estimated),
	}
	if withHistory {
		rec.HistoryID = historyID.Int64
	}
	return rec, nil
}

func nullableInt64(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}

func nullableFloat64(v *float64) any {
	if v == nil {
		return nil
	}
	return *v
}

func int64Ptr(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	n := v.Int64
	return &n
}

func float64Ptr(v sql.NullFloat64) *float64 {
	if !v.Valid {
		return nil
	}
	f := v.Float64
	return &f
}

// Executor telemetry history retention.
//
// executor_telemetry_history is append-only: every dash probe appends one row
// per backend (UpsertExecutorTelemetry), so without maintenance it grows
// unbounded. This explicit prune path mirrors the lane_events dual-limit
// model (age first, then newest-row cap). A zero dimension disables that
// limit at this layer (0 = unlimited); the CLI resolves defaults before
// calling. executor_telemetry_current is never touched. Pruning is
// explicit-only: Open/Upsert never delete history.

// ExecutorTelemetryHistoryRetentionPolicy is the dual-limit retention policy
// for executor_telemetry_history. ObservedAtMS (epoch ms, the same unit the
// writer stores) is the age column.
type ExecutorTelemetryHistoryRetentionPolicy struct {
	MaxAgeMS int64 `json:"max_age_ms"`
	MaxRows  int64 `json:"max_rows"`
	// BatchSize caps rows deleted per statement/transaction so a large
	// backlog never holds one long write transaction. 0 uses
	// DefaultExecutorTelemetryHistoryPruneBatchSize.
	BatchSize int64 `json:"batch_size,omitempty"`
	DryRun    bool  `json:"dry_run,omitempty"`
}

const (
	// DefaultExecutorTelemetryHistoryMaxAgeMS keeps 30 days of history,
	// matching the lane_events/lane_inbox/events-info retention window.
	DefaultExecutorTelemetryHistoryMaxAgeMS = int64(30 * 24 * time.Hour / time.Millisecond)
	// DefaultExecutorTelemetryHistoryMaxRows keeps at most 200,000 newest
	// rows, matching lane_events/lane_inbox. At the dash collect cadence
	// (10s default interval, one row per backend per probe) this is a
	// backstop far above the 30-day window for a handful of backends and
	// only bites if probe cadence or backend count grows sharply.
	DefaultExecutorTelemetryHistoryMaxRows = int64(200_000)
	// DefaultExecutorTelemetryHistoryPruneBatchSize bounds each DELETE
	// statement (its own transaction) during apply.
	DefaultExecutorTelemetryHistoryPruneBatchSize = int64(5_000)
)

// ExecutorTelemetryHistoryPruneResult reports what a prune did (or, in
// dry-run mode, would do). Deleted* counts are the would-delete inventory in
// dry-run mode, same convention as LaneEventPruneResult; WouldDelete mirrors
// DeletedTotal for inventory consumers. Oldest/NewestObservedAtMS bound the
// deleted (or would-delete) set; RemainingOldestObservedAtMS is the oldest
// surviving row. Zero means "none".
type ExecutorTelemetryHistoryPruneResult struct {
	DeletedByAge                int64 `json:"deleted_by_age"`
	DeletedByCap                int64 `json:"deleted_by_cap"`
	DeletedTotal                int64 `json:"deleted_total"`
	WouldDelete                 int64 `json:"would_delete"`
	Remaining                   int64 `json:"remaining"`
	BytesEstimated              int64 `json:"bytes_estimated"`
	Batches                     int64 `json:"batches"`
	CutoffMS                    int64 `json:"cutoff_ms,omitempty"`
	OldestObservedAtMS          int64 `json:"oldest_observed_at_ms,omitempty"`
	NewestObservedAtMS          int64 `json:"newest_observed_at_ms,omitempty"`
	RemainingOldestObservedAtMS int64 `json:"remaining_oldest_observed_at_ms,omitempty"`
	MaxRows                     int64 `json:"max_rows"`
	MaxAgeMS                    int64 `json:"max_age_ms"`
	BatchSize                   int64 `json:"batch_size"`
	DryRun                      bool  `json:"dry_run,omitempty"`
}

// telemetryHistoryBytesExpr estimates stored bytes per history row: text
// payload lengths plus a fixed allowance for the numeric columns, rowid and
// index entries. It is an inventory estimate, not a page-accurate reclaim
// figure (freed pages return to the freelist, not the filesystem).
const telemetryHistoryBytesExpr = `(length(backend)+length(source)+64)`

// PruneExecutorTelemetryHistory applies the dual-limit policy to
// executor_telemetry_history only. Age-expired rows go first, then the cap
// removes the oldest excess by (observed_at_ms, history_id). Apply deletes
// in BatchSize chunks, each statement its own transaction, so no long write
// lock is held; a crash mid-apply leaves a partially pruned table that the
// next run converges (idempotent).
func (s *Store) PruneExecutorTelemetryHistory(ctx context.Context, p ExecutorTelemetryHistoryRetentionPolicy) (ExecutorTelemetryHistoryPruneResult, error) {
	batch := p.BatchSize
	if batch == 0 {
		batch = DefaultExecutorTelemetryHistoryPruneBatchSize
	}
	res := ExecutorTelemetryHistoryPruneResult{
		MaxRows: p.MaxRows, MaxAgeMS: p.MaxAgeMS, BatchSize: batch, DryRun: p.DryRun,
	}
	if s == nil || s.db == nil {
		return res, fmt.Errorf("%w: nil store", ErrInvalid)
	}
	if p.MaxAgeMS < 0 || p.MaxRows < 0 || p.BatchSize < 0 {
		return res, fmt.Errorf("%w: executor telemetry history retention limits must be >= 0", ErrInvalid)
	}
	if s.degraded != "" && !p.DryRun {
		return res, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	var total int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM executor_telemetry_history`).Scan(&total); err != nil {
		return res, fmt.Errorf("bridgedb: count executor telemetry history: %w", err)
	}
	// Snapshot-read-only stores (dry-run inventory) carry no clock; mirror
	// PruneLaneEvents and fall back to wall time instead of dereferencing
	// a nil opts.Now.
	now := time.Now().UTC().UnixMilli()
	if s.opts.Now != nil {
		now = s.nowMS()
	}
	byAge, ageBytes := int64(0), int64(0)
	if p.MaxAgeMS > 0 {
		res.CutoffMS = now - p.MaxAgeMS
		if err := s.db.QueryRowContext(ctx,
			`SELECT COUNT(*), COALESCE(SUM(`+telemetryHistoryBytesExpr+`),0)
			 FROM executor_telemetry_history WHERE observed_at_ms < ?`,
			res.CutoffMS).Scan(&byAge, &ageBytes); err != nil {
			return res, fmt.Errorf("bridgedb: count expired executor telemetry history: %w", err)
		}
	}
	remainingAfterAge := total - byAge
	byCap, capBytes := int64(0), int64(0)
	if p.MaxRows > 0 && remainingAfterAge > p.MaxRows {
		byCap = remainingAfterAge - p.MaxRows
		// Cap victims are the oldest survivors of the age phase.
		query := `SELECT COALESCE(SUM(b),0) FROM (
			SELECT ` + telemetryHistoryBytesExpr + ` AS b FROM executor_telemetry_history
			ORDER BY observed_at_ms ASC, history_id ASC LIMIT ?)`
		args := []any{byCap}
		if p.MaxAgeMS > 0 {
			query = `SELECT COALESCE(SUM(b),0) FROM (
				SELECT ` + telemetryHistoryBytesExpr + ` AS b FROM executor_telemetry_history
				WHERE observed_at_ms >= ? ORDER BY observed_at_ms ASC, history_id ASC LIMIT ?)`
			args = []any{res.CutoffMS, byCap}
		}
		if err := s.db.QueryRowContext(ctx, query, args...).Scan(&capBytes); err != nil {
			return res, fmt.Errorf("bridgedb: count executor telemetry history cap bytes: %w", err)
		}
	}
	res.DeletedByAge = byAge
	res.DeletedByCap = byCap
	res.DeletedTotal = byAge + byCap
	res.WouldDelete = res.DeletedTotal
	res.Remaining = remainingAfterAge - byCap
	res.BytesEstimated = ageBytes + capBytes

	// Bounds of the deleted set and of the survivors. Survivors are the
	// newest Remaining rows (age and cap both remove from the old end).
	if res.DeletedTotal > 0 {
		var oldest, newest sql.NullInt64
		// Deleted set = age-expired rows plus the oldest byCap survivors.
		query := `SELECT MIN(observed_at_ms), MAX(observed_at_ms) FROM (
			SELECT observed_at_ms FROM executor_telemetry_history
			ORDER BY observed_at_ms ASC, history_id ASC LIMIT ?)`
		args := []any{res.DeletedTotal}
		if err := s.db.QueryRowContext(ctx, query, args...).Scan(&oldest, &newest); err != nil {
			return res, fmt.Errorf("bridgedb: executor telemetry history deleted bounds: %w", err)
		}
		res.OldestObservedAtMS = oldest.Int64
		res.NewestObservedAtMS = newest.Int64
	}
	if res.Remaining > 0 {
		var remOldest sql.NullInt64
		if err := s.db.QueryRowContext(ctx,
			`SELECT MIN(observed_at_ms) FROM (
				SELECT observed_at_ms FROM executor_telemetry_history
				ORDER BY observed_at_ms DESC, history_id DESC LIMIT ?)`,
			res.Remaining).Scan(&remOldest); err != nil {
			return res, fmt.Errorf("bridgedb: executor telemetry history remaining bounds: %w", err)
		}
		res.RemainingOldestObservedAtMS = remOldest.Int64
	}
	if p.DryRun || res.DeletedTotal == 0 {
		return res, nil
	}

	deleteBatch := func(limit int64, where string, args ...any) (int64, error) {
		// One statement = one transaction: the write lock is released
		// between batches for concurrent dash writers. limit is
		// min(batch, rows still to delete): the cap phase has no WHERE
		// bound, so an uncapped batch would delete past the cap.
		if limit > batch {
			limit = batch
		}
		r, err := s.db.ExecContext(ctx,
			`DELETE FROM executor_telemetry_history WHERE history_id IN (
				SELECT history_id FROM executor_telemetry_history `+where+`
				ORDER BY observed_at_ms ASC, history_id ASC LIMIT ?)`,
			append(args, limit)...)
		if err != nil {
			return 0, err
		}
		n, _ := r.RowsAffected()
		return n, nil
	}
	var deletedAge, deletedCap int64
	for deletedAge < byAge {
		n, err := deleteBatch(byAge-deletedAge, `WHERE observed_at_ms < ?`, res.CutoffMS)
		if err != nil {
			return res, fmt.Errorf("bridgedb: prune executor telemetry history by age: %w", err)
		}
		if n == 0 {
			break
		}
		deletedAge += n
		res.Batches++
		if err := ctx.Err(); err != nil {
			return res, err
		}
	}
	// Re-count before the cap phase: rows appended during the age phase
	// shift the excess, and Remaining must stay stored truth.
	var afterAge int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM executor_telemetry_history`).Scan(&afterAge); err != nil {
		return res, fmt.Errorf("bridgedb: recount executor telemetry history: %w", err)
	}
	if p.MaxRows > 0 && afterAge > p.MaxRows {
		excess := afterAge - p.MaxRows
		for deletedCap < excess {
			n, err := deleteBatch(excess-deletedCap, ``)
			if err != nil {
				return res, fmt.Errorf("bridgedb: prune executor telemetry history by cap: %w", err)
			}
			if n == 0 {
				break
			}
			deletedCap += n
			res.Batches++
			if err := ctx.Err(); err != nil {
				return res, err
			}
		}
	}
	res.DeletedByAge = deletedAge
	res.DeletedByCap = deletedCap
	res.DeletedTotal = deletedAge + deletedCap
	res.WouldDelete = res.DeletedTotal
	var after int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM executor_telemetry_history`).Scan(&after); err == nil {
		res.Remaining = after
	}
	if res.Remaining > 0 {
		var remOldest sql.NullInt64
		if err := s.db.QueryRowContext(ctx,
			`SELECT MIN(observed_at_ms) FROM executor_telemetry_history`).Scan(&remOldest); err == nil {
			res.RemainingOldestObservedAtMS = remOldest.Int64
		}
	} else {
		res.RemainingOldestObservedAtMS = 0
	}
	return res, nil
}
