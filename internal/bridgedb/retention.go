package bridgedb

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Generic events retention (the unified log_events surface).
//
// The events table is append-only history: nothing updates or deletes a row in
// place except this explicit maintenance path. The policy mirrors the
// cred_events dual-limit pattern (age first, then row cap) and follows the
// design's level tiers: debug/info are hot for 30 days while
// warn/error/critical are kept for 90 days. A zero dimension disables that
// limit at this layer; the CLI resolves the defaults before calling.
// Pruning is explicit-only: Open/AppendEvent never delete history.

// EventRetentionPolicy is the dual-limit retention policy for events.
type EventRetentionPolicy struct {
	// MaxAgeMS applies to debug/info rows (0 disables this tier).
	MaxAgeMS int64 `json:"max_age_ms"`
	// MaxSevereAgeMS applies to warn/error/critical rows (0 disables).
	MaxSevereAgeMS int64 `json:"max_severe_age_ms"`
	// MaxRows keeps at most this many newest rows across all levels.
	MaxRows int64 `json:"max_rows"`
	DryRun  bool  `json:"dry_run,omitempty"`
}

const (
	// DefaultEventRetentionMaxAgeMS: keep debug/info events for 30 days.
	DefaultEventRetentionMaxAgeMS = int64(30 * 24 * time.Hour / time.Millisecond)
	// DefaultEventRetentionMaxSevereAgeMS: keep warn/error/critical for 90 days.
	DefaultEventRetentionMaxSevereAgeMS = int64(90 * 24 * time.Hour / time.Millisecond)
	// DefaultEventRetentionMaxRows: keep at most 1,000,000 newest events.
	DefaultEventRetentionMaxRows = int64(1_000_000)
)

// EventPruneResult reports what a PruneEvents call did (or, in dry-run mode,
// would do).
type EventPruneResult struct {
	DeletedByAge       int64 `json:"deleted_by_age"`
	DeletedBySevereAge int64 `json:"deleted_by_severe_age"`
	DeletedByCap       int64 `json:"deleted_by_cap"`
	DeletedTotal       int64 `json:"deleted_total"`
	Remaining          int64 `json:"remaining"`
	CutoffMS           int64 `json:"cutoff_ms,omitempty"`
	SevereCutoffMS     int64 `json:"severe_cutoff_ms,omitempty"`
	MaxRows            int64 `json:"max_rows"`
	MaxAgeMS           int64 `json:"max_age_ms"`
	MaxSevereAgeMS     int64 `json:"max_severe_age_ms"`
	DryRun             bool  `json:"dry_run,omitempty"`
}

// PruneEvents applies the dual-limit retention policy in one transaction.
// Age tiers are deleted first (debug/info then warn/error/critical), then the
// row cap removes the oldest excess by (occurred_at, seq). Other tables in the
// shared bridge.db are never touched.
func (s *Store) PruneEvents(ctx context.Context, p EventRetentionPolicy) (EventPruneResult, error) {
	res := EventPruneResult{
		MaxRows: p.MaxRows, MaxAgeMS: p.MaxAgeMS,
		MaxSevereAgeMS: p.MaxSevereAgeMS, DryRun: p.DryRun,
	}
	if s == nil || s.db == nil {
		return res, fmt.Errorf("%w: nil store", ErrInvalid)
	}
	if p.MaxAgeMS < 0 || p.MaxSevereAgeMS < 0 || p.MaxRows < 0 {
		return res, fmt.Errorf("%w: retention limits must be >= 0", ErrInvalid)
	}
	if s.degraded != "" {
		return res, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	var total int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM events`).Scan(&total); err != nil {
		return res, fmt.Errorf("bridgedb: count events: %w", err)
	}
	now := s.nowMS()
	byAge, bySevere := int64(0), int64(0)
	if p.MaxAgeMS > 0 {
		res.CutoffMS = now - p.MaxAgeMS
		if err := s.db.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM events WHERE occurred_at < ? AND level IN ('debug','info')`,
			res.CutoffMS).Scan(&byAge); err != nil {
			return res, fmt.Errorf("bridgedb: count expired events: %w", err)
		}
	}
	if p.MaxSevereAgeMS > 0 {
		res.SevereCutoffMS = now - p.MaxSevereAgeMS
		if err := s.db.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM events WHERE occurred_at < ? AND level IN ('warn','error','critical')`,
			res.SevereCutoffMS).Scan(&bySevere); err != nil {
			return res, fmt.Errorf("bridgedb: count expired severe events: %w", err)
		}
	}
	remainingAfterAge := total - byAge - bySevere
	byCap := int64(0)
	if p.MaxRows > 0 && remainingAfterAge > p.MaxRows {
		byCap = remainingAfterAge - p.MaxRows
	}
	res.DeletedByAge = byAge
	res.DeletedBySevereAge = bySevere
	res.DeletedByCap = byCap
	res.DeletedTotal = byAge + bySevere + byCap
	res.Remaining = remainingAfterAge - byCap
	if p.DryRun || res.DeletedTotal == 0 {
		return res, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return res, fmt.Errorf("bridgedb: prune events begin: %w", err)
	}
	defer tx.Rollback()
	if p.MaxAgeMS > 0 {
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM events WHERE occurred_at < ? AND level IN ('debug','info')`,
			res.CutoffMS); err != nil {
			return EventPruneResult{}, fmt.Errorf("bridgedb: prune events by age: %w", err)
		}
	}
	if p.MaxSevereAgeMS > 0 {
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM events WHERE occurred_at < ? AND level IN ('warn','error','critical')`,
			res.SevereCutoffMS); err != nil {
			return EventPruneResult{}, fmt.Errorf("bridgedb: prune severe events by age: %w", err)
		}
	}
	if byCap > 0 {
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM events WHERE seq IN (SELECT seq FROM events ORDER BY occurred_at ASC, seq ASC LIMIT ?)`,
			byCap); err != nil {
			return EventPruneResult{}, fmt.Errorf("bridgedb: prune events by cap: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return EventPruneResult{}, fmt.Errorf("bridgedb: prune events commit: %w", err)
	}
	// Re-count so Remaining is the stored truth, not arithmetic optimism.
	var after int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM events`).Scan(&after); err == nil {
		res.Remaining = after
		res.DeletedTotal = total - after
	}
	return res, nil
}

// Lane-event journal retention (schema v13 lane_events).
//
// lane_events is append-only operational history written by the reconciler
// owner. Growth was previously unbounded. This explicit maintenance path uses
// the same dual-limit model as events: optional age cutoff first, then a
// newest-row cap. A zero dimension disables that limit. Nothing else in
// Open/Append deletes history.

// LaneEventRetentionPolicy is the dual-limit retention policy for lane_events.
type LaneEventRetentionPolicy struct {
	MaxAgeMS int64 `json:"max_age_ms"`
	MaxRows  int64 `json:"max_rows"`
	DryRun   bool  `json:"dry_run,omitempty"`
}

const (
	// DefaultLaneEventRetentionMaxAgeMS keeps lane events for 30 days.
	DefaultLaneEventRetentionMaxAgeMS = int64(30 * 24 * time.Hour / time.Millisecond)
	// DefaultLaneEventRetentionMaxRows keeps at most 200,000 newest rows.
	DefaultLaneEventRetentionMaxRows = int64(200_000)
)

// LaneEventPruneResult reports what PruneLaneEvents did (or would do).
type LaneEventPruneResult struct {
	DeletedByAge   int64 `json:"deleted_by_age"`
	DeletedByCap   int64 `json:"deleted_by_cap"`
	DeletedTotal   int64 `json:"deleted_total"`
	Remaining      int64 `json:"remaining"`
	BytesEstimated int64 `json:"bytes_estimated"`
	CutoffMS       int64 `json:"cutoff_ms,omitempty"`
	MaxRows        int64 `json:"max_rows"`
	MaxAgeMS       int64 `json:"max_age_ms"`
	DryRun         bool  `json:"dry_run,omitempty"`
}

const laneEventBytesExpr = `(length(lane_id)+length(kind)+length(from_state)+length(to_state)+length(source)+length(external_id)+length(reason)+length(payload_json))`

// PruneLaneEvents applies the lane_events dual-limit policy in one transaction.
// It never touches any other table.
func (s *Store) PruneLaneEvents(ctx context.Context, p LaneEventRetentionPolicy) (LaneEventPruneResult, error) {
	res := LaneEventPruneResult{
		MaxRows: p.MaxRows, MaxAgeMS: p.MaxAgeMS, DryRun: p.DryRun,
	}
	if s == nil || s.db == nil {
		return res, fmt.Errorf("%w: nil store", ErrInvalid)
	}
	if p.MaxAgeMS < 0 || p.MaxRows < 0 {
		return res, fmt.Errorf("%w: lane_events retention limits must be >= 0", ErrInvalid)
	}
	if s.degraded != "" {
		return res, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	var total int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_events`).Scan(&total); err != nil {
		return res, fmt.Errorf("bridgedb: count lane_events: %w", err)
	}
	now := time.Now().UTC().UnixMilli()
	if s.opts.Now != nil {
		now = s.nowMS()
	}
	byAge, ageBytes := int64(0), int64(0)
	if p.MaxAgeMS > 0 {
		res.CutoffMS = now - p.MaxAgeMS
		if err := s.db.QueryRowContext(ctx,
			`SELECT COUNT(*), COALESCE(SUM(`+laneEventBytesExpr+`),0) FROM lane_events WHERE created_at < ?`,
			res.CutoffMS).Scan(&byAge, &ageBytes); err != nil {
			return res, fmt.Errorf("bridgedb: count expired lane_events: %w", err)
		}
	}
	remainingAfterAge := total - byAge
	byCap, capBytes := int64(0), int64(0)
	if p.MaxRows > 0 && remainingAfterAge > p.MaxRows {
		byCap = remainingAfterAge - p.MaxRows
		query := `SELECT COALESCE(SUM(b),0) FROM (
			SELECT ` + laneEventBytesExpr + ` AS b FROM lane_events
			ORDER BY created_at ASC, event_id ASC LIMIT ?)`
		args := []any{byCap}
		if p.MaxAgeMS > 0 {
			query = `SELECT COALESCE(SUM(b),0) FROM (
				SELECT ` + laneEventBytesExpr + ` AS b FROM lane_events
				WHERE created_at >= ? ORDER BY created_at ASC, event_id ASC LIMIT ?)`
			args = []any{res.CutoffMS, byCap}
		}
		if err := s.db.QueryRowContext(ctx, query, args...).Scan(&capBytes); err != nil {
			return res, fmt.Errorf("bridgedb: count lane_events cap bytes: %w", err)
		}
	}
	res.DeletedByAge = byAge
	res.DeletedByCap = byCap
	res.DeletedTotal = byAge + byCap
	res.Remaining = remainingAfterAge - byCap
	res.BytesEstimated = ageBytes + capBytes
	if p.DryRun || res.DeletedTotal == 0 {
		return res, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return res, fmt.Errorf("bridgedb: prune lane_events begin: %w", err)
	}
	defer tx.Rollback()
	if byAge > 0 {
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM lane_events WHERE created_at < ?`, res.CutoffMS); err != nil {
			return LaneEventPruneResult{}, fmt.Errorf("bridgedb: prune lane_events by age: %w", err)
		}
	}
	if byCap > 0 {
		if p.MaxAgeMS > 0 {
			if _, err := tx.ExecContext(ctx,
				`DELETE FROM lane_events WHERE event_id IN (
					SELECT event_id FROM lane_events WHERE created_at >= ?
					ORDER BY created_at ASC, event_id ASC LIMIT ?)`,
				res.CutoffMS, byCap); err != nil {
				return LaneEventPruneResult{}, fmt.Errorf("bridgedb: prune lane_events by cap: %w", err)
			}
		} else if _, err := tx.ExecContext(ctx,
			`DELETE FROM lane_events WHERE event_id IN (
				SELECT event_id FROM lane_events
				ORDER BY created_at ASC, event_id ASC LIMIT ?)`, byCap); err != nil {
			return LaneEventPruneResult{}, fmt.Errorf("bridgedb: prune lane_events by cap: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return LaneEventPruneResult{}, fmt.Errorf("bridgedb: prune lane_events commit: %w", err)
	}
	var after int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_events`).Scan(&after); err == nil {
		res.Remaining = after
		res.DeletedTotal = total - after
	}
	return res, nil
}

// Lane-inbox table retention (schema lane_inbox), complementing filesystem
// lane-inbox directory cleanup. Uses the same age-first + newest-row-cap
// dual-limit model as lane_events. Explicit maintenance only.

// LaneInboxRetentionPolicy is the dual-limit retention policy for lane_inbox.
type LaneInboxRetentionPolicy struct {
	MaxAgeMS int64 `json:"max_age_ms"`
	MaxRows  int64 `json:"max_rows"`
	DryRun   bool  `json:"dry_run,omitempty"`
}

const (
	// DefaultLaneInboxRetentionMaxAgeMS keeps lane_inbox rows for 30 days.
	DefaultLaneInboxRetentionMaxAgeMS = int64(30 * 24 * time.Hour / time.Millisecond)
	// DefaultLaneInboxRetentionMaxRows keeps at most 200,000 newest rows.
	DefaultLaneInboxRetentionMaxRows = int64(200_000)
)

// LaneInboxPruneResult reports what PruneLaneInbox did (or would do).
type LaneInboxPruneResult struct {
	DeletedByAge   int64 `json:"deleted_by_age"`
	DeletedByCap   int64 `json:"deleted_by_cap"`
	DeletedTotal   int64 `json:"deleted_total"`
	Remaining      int64 `json:"remaining"`
	BytesEstimated int64 `json:"bytes_estimated"`
	CutoffMS       int64 `json:"cutoff_ms,omitempty"`
	MaxRows        int64 `json:"max_rows"`
	MaxAgeMS       int64 `json:"max_age_ms"`
	DryRun         bool  `json:"dry_run,omitempty"`
}

const laneInboxBytesExpr = `(length(lane_id)+length(kind)+length(external_id)+length(summary)+length(trace)+length(branch)+length(commit_ref)+length(marker))`

// PruneLaneInbox applies the lane_inbox dual-limit policy in one transaction.
// It never touches any other table.
func (s *Store) PruneLaneInbox(ctx context.Context, p LaneInboxRetentionPolicy) (LaneInboxPruneResult, error) {
	res := LaneInboxPruneResult{
		MaxRows: p.MaxRows, MaxAgeMS: p.MaxAgeMS, DryRun: p.DryRun,
	}
	if s == nil || s.db == nil {
		return res, fmt.Errorf("%w: nil store", ErrInvalid)
	}
	if p.MaxAgeMS < 0 || p.MaxRows < 0 {
		return res, fmt.Errorf("%w: lane_inbox retention limits must be >= 0", ErrInvalid)
	}
	if s.degraded != "" {
		return res, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	var total int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_inbox`).Scan(&total); err != nil {
		return res, fmt.Errorf("bridgedb: count lane_inbox: %w", err)
	}
	now := time.Now().UTC().UnixMilli()
	if s.opts.Now != nil {
		now = s.nowMS()
	}
	byAge, ageBytes := int64(0), int64(0)
	if p.MaxAgeMS > 0 {
		res.CutoffMS = now - p.MaxAgeMS
		if err := s.db.QueryRowContext(ctx,
			`SELECT COUNT(*), COALESCE(SUM(`+laneInboxBytesExpr+`),0) FROM lane_inbox WHERE created_at < ?`,
			res.CutoffMS).Scan(&byAge, &ageBytes); err != nil {
			return res, fmt.Errorf("bridgedb: count expired lane_inbox: %w", err)
		}
	}
	remainingAfterAge := total - byAge
	byCap, capBytes := int64(0), int64(0)
	if p.MaxRows > 0 && remainingAfterAge > p.MaxRows {
		byCap = remainingAfterAge - p.MaxRows
		query := `SELECT COALESCE(SUM(b),0) FROM (
			SELECT ` + laneInboxBytesExpr + ` AS b FROM lane_inbox
			ORDER BY created_at ASC, rowid ASC LIMIT ?)`
		args := []any{byCap}
		if p.MaxAgeMS > 0 {
			query = `SELECT COALESCE(SUM(b),0) FROM (
				SELECT ` + laneInboxBytesExpr + ` AS b FROM lane_inbox
				WHERE created_at >= ? ORDER BY created_at ASC, rowid ASC LIMIT ?)`
			args = []any{res.CutoffMS, byCap}
		}
		if err := s.db.QueryRowContext(ctx, query, args...).Scan(&capBytes); err != nil {
			return res, fmt.Errorf("bridgedb: count lane_inbox cap bytes: %w", err)
		}
	}
	res.DeletedByAge = byAge
	res.DeletedByCap = byCap
	res.DeletedTotal = byAge + byCap
	res.Remaining = remainingAfterAge - byCap
	res.BytesEstimated = ageBytes + capBytes
	if p.DryRun || res.DeletedTotal == 0 {
		return res, nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return res, fmt.Errorf("bridgedb: prune lane_inbox begin: %w", err)
	}
	defer tx.Rollback()
	if byAge > 0 {
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM lane_inbox WHERE created_at < ?`, res.CutoffMS); err != nil {
			return LaneInboxPruneResult{}, fmt.Errorf("bridgedb: prune lane_inbox by age: %w", err)
		}
	}
	if byCap > 0 {
		if p.MaxAgeMS > 0 {
			if _, err := tx.ExecContext(ctx,
				`DELETE FROM lane_inbox WHERE rowid IN (
					SELECT rowid FROM lane_inbox WHERE created_at >= ?
					ORDER BY created_at ASC, rowid ASC LIMIT ?)`,
				res.CutoffMS, byCap); err != nil {
				return LaneInboxPruneResult{}, fmt.Errorf("bridgedb: prune lane_inbox by cap: %w", err)
			}
		} else if _, err := tx.ExecContext(ctx,
			`DELETE FROM lane_inbox WHERE rowid IN (
				SELECT rowid FROM lane_inbox
				ORDER BY created_at ASC, rowid ASC LIMIT ?)`, byCap); err != nil {
			return LaneInboxPruneResult{}, fmt.Errorf("bridgedb: prune lane_inbox by cap: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return LaneInboxPruneResult{}, fmt.Errorf("bridgedb: prune lane_inbox commit: %w", err)
	}
	var after int64
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM lane_inbox`).Scan(&after); err == nil {
		res.Remaining = after
		res.DeletedTotal = total - after
	}
	return res, nil
}

// WALCheckpointResult reports a bridge.db WAL checkpoint (or dry-run size).
type WALCheckpointResult struct {
	Mode           string `json:"mode"`
	DryRun         bool   `json:"dry_run,omitempty"`
	Busy           int64  `json:"busy"`
	LogFrames      int64  `json:"log_frames"`
	Checkpointed   int64  `json:"checkpointed_frames"`
	WALBytesBefore int64  `json:"wal_bytes_before"`
	WALBytesAfter  int64  `json:"wal_bytes_after"`
	BytesFreed     int64  `json:"bytes_freed"`
}

func normalizeCheckpointMode(mode string) (string, error) {
	m := strings.ToUpper(strings.TrimSpace(mode))
	if m == "" {
		m = "TRUNCATE"
	}
	switch m {
	case "PASSIVE", "FULL", "RESTART", "TRUNCATE":
		return m, nil
	default:
		return "", fmt.Errorf("%w: checkpoint mode %q", ErrInvalid, mode)
	}
}

func walSize(path string) int64 {
	st, err := os.Stat(path + "-wal")
	if err != nil || st.IsDir() {
		return 0
	}
	return st.Size()
}

// InspectWALCheckpoint reports the current WAL size without opening SQLite or
// writing anything (safe for dry-run inventory).
func InspectWALCheckpoint(path, mode string) (WALCheckpointResult, error) {
	m, err := normalizeCheckpointMode(mode)
	if err != nil {
		return WALCheckpointResult{}, err
	}
	abs, aerr := filepath.Abs(path)
	if aerr != nil {
		return WALCheckpointResult{}, fmt.Errorf("bridgedb: resolve path: %w", aerr)
	}
	n := walSize(abs)
	return WALCheckpointResult{
		Mode: m, DryRun: true, WALBytesBefore: n, WALBytesAfter: n,
	}, nil
}

// CheckpointWAL runs PRAGMA wal_checkpoint(<mode>) and reports WAL bytes
// before/after. DryRun never touches SQLite or sidecar files.
func (s *Store) CheckpointWAL(ctx context.Context, mode string, dryRun bool) (WALCheckpointResult, error) {
	if s == nil || s.path == "" {
		return WALCheckpointResult{}, fmt.Errorf("%w: nil store", ErrInvalid)
	}
	m, err := normalizeCheckpointMode(mode)
	if err != nil {
		return WALCheckpointResult{}, err
	}
	if dryRun {
		return InspectWALCheckpoint(s.path, m)
	}
	if s.db == nil {
		return WALCheckpointResult{}, fmt.Errorf("%w: nil db", ErrInvalid)
	}
	if s.degraded != "" {
		return WALCheckpointResult{}, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	res := WALCheckpointResult{Mode: m, WALBytesBefore: walSize(s.path)}
	row := s.db.QueryRowContext(ctx, `PRAGMA wal_checkpoint(`+m+`)`)
	if err := row.Scan(&res.Busy, &res.LogFrames, &res.Checkpointed); err != nil {
		return WALCheckpointResult{}, fmt.Errorf("bridgedb: wal checkpoint %s: %w", m, err)
	}
	res.WALBytesAfter = walSize(s.path)
	if res.WALBytesBefore > res.WALBytesAfter {
		res.BytesFreed = res.WALBytesBefore - res.WALBytesAfter
	}
	return res, nil
}
