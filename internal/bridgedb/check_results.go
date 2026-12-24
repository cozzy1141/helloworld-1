package bridgedb

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// Check-result tracking in the unified DB (PLAN §2.1 check结果追踪入bridge.db).
// One row per observed check outcome; producers (dash DB-read evidence,
// colab credential import, acceptance scripts) record through this single
// writer entry instead of scattering results across logs and JSON files.
// Semantics: a source/name that was never recorded yields no rows — that is
// UNKNOWN, never a synthetic pass or a zero count. duration_ms NULL means
// not measured. detail/evidence_ref carry pointers and short conclusions
// only, never credentials or raw log bodies.
const (
	CheckStatusPass    = "pass"
	CheckStatusFail    = "fail"
	CheckStatusWarn    = "warn"
	CheckStatusUnknown = "unknown"
	CheckStatusSkip    = "skip"
)

// CheckResultRecord is one observed check outcome.
type CheckResultRecord struct {
	Source       string `json:"source"`
	Name         string `json:"name"`
	Subject      string `json:"subject,omitempty"`
	Status       string `json:"status"`
	ObservedAtMS int64  `json:"observed_at_ms"`
	DurationMS   *int64 `json:"duration_ms,omitempty"`
	Detail       string `json:"detail,omitempty"`
	EvidenceRef  string `json:"evidence_ref,omitempty"`
	RunID        string `json:"run_id,omitempty"`
}

// CheckResultSummary aggregates rows at/after a cutoff. Sources lists only
// sources actually observed in the window; absence means UNKNOWN.
type CheckResultSummary struct {
	SinceMS  int64          `json:"since_ms"`
	Total    int            `json:"total"`
	ByStatus map[string]int `json:"by_status"`
	Sources  []string       `json:"sources"`
}

func validCheckStatus(s string) bool {
	switch s {
	case CheckStatusPass, CheckStatusFail, CheckStatusWarn, CheckStatusUnknown, CheckStatusSkip:
		return true
	}
	return false
}

// RecordCheckResult inserts one outcome idempotently: re-recording the same
// (source,name,subject,observed_at_ms) is a no-op returning inserted=false.
func (s *Store) RecordCheckResult(ctx context.Context, r CheckResultRecord) (bool, error) {
	r.Source = strings.TrimSpace(r.Source)
	r.Name = strings.TrimSpace(r.Name)
	if r.Source == "" || len(r.Source) > 128 || r.Name == "" || len(r.Name) > 128 ||
		len(r.Subject) > 256 || !validCheckStatus(r.Status) || r.ObservedAtMS <= 0 ||
		len(r.Detail) > 1024 || len(r.EvidenceRef) > 512 || len(r.RunID) > 128 ||
		(r.DurationMS != nil && *r.DurationMS < 0) {
		return false, fmt.Errorf("%w: check result %+v", ErrInvalid, r)
	}
	var dur any
	if r.DurationMS != nil {
		dur = *r.DurationMS
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT OR IGNORE INTO check_results
			(source,name,subject,status,observed_at_ms,duration_ms,detail,evidence_ref,run_id)
		VALUES (?,?,?,?,?,?,?,?,?)`,
		r.Source, r.Name, r.Subject, r.Status, r.ObservedAtMS, dur, r.Detail, r.EvidenceRef, r.RunID)
	if err != nil {
		return false, fmt.Errorf("record check result: %w", err)
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// LatestCheckResults returns the newest row per (name,subject) for one
// source, ordered by name/subject. No rows means never observed (UNKNOWN).
func (s *Store) LatestCheckResults(ctx context.Context, source string) ([]CheckResultRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT source,name,subject,status,observed_at_ms,duration_ms,detail,evidence_ref,run_id
		FROM check_results c
		WHERE source = ? AND observed_at_ms = (
			SELECT MAX(observed_at_ms) FROM check_results
			WHERE source = c.source AND name = c.name AND subject = c.subject)
		ORDER BY name, subject`, strings.TrimSpace(source))
	if err != nil {
		return nil, fmt.Errorf("latest check results: %w", err)
	}
	defer rows.Close()
	var out []CheckResultRecord
	for rows.Next() {
		var r CheckResultRecord
		var dur sql.NullInt64
		if err := rows.Scan(&r.Source, &r.Name, &r.Subject, &r.Status, &r.ObservedAtMS,
			&dur, &r.Detail, &r.EvidenceRef, &r.RunID); err != nil {
			return nil, err
		}
		if dur.Valid {
			v := dur.Int64
			r.DurationMS = &v
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// CheckResultSummary counts outcomes observed at/after sinceMS (0 = all).
func (s *Store) CheckResultSummary(ctx context.Context, sinceMS int64) (CheckResultSummary, error) {
	sum := CheckResultSummary{SinceMS: sinceMS, ByStatus: map[string]int{}}
	rows, err := s.db.QueryContext(ctx, `
		SELECT status, COUNT(*) FROM check_results
		WHERE observed_at_ms >= ? GROUP BY status`, sinceMS)
	if err != nil {
		return sum, fmt.Errorf("check result summary: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var status string
		var n int
		if err := rows.Scan(&status, &n); err != nil {
			return sum, err
		}
		sum.ByStatus[status] = n
		sum.Total += n
	}
	if err := rows.Err(); err != nil {
		return sum, err
	}
	srcRows, err := s.db.QueryContext(ctx, `
		SELECT DISTINCT source FROM check_results
		WHERE observed_at_ms >= ? ORDER BY source`, sinceMS)
	if err != nil {
		return sum, fmt.Errorf("check result sources: %w", err)
	}
	defer srcRows.Close()
	for srcRows.Next() {
		var src string
		if err := srcRows.Scan(&src); err != nil {
			return sum, err
		}
		sum.Sources = append(sum.Sources, src)
	}
	return sum, srcRows.Err()
}
