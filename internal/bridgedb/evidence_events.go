package bridgedb

// evidence_events / flag_audit: the production-persistent true-row surface
// (evidence-events-table). Real actions (enable/wiring startup self-report,
// deploy canary, dash login, Actions account/dispatch) append one row in the
// same transaction as the action's own DB write where one exists; keeper's
// probe reads this table (and *audit* tables) with immutable=1, so every
// append checkpoints the WAL best-effort or the probe would miss fresh rows
// until autocheckpoint. The table is bounded by 90-day retention plus a row
// cap enforced on append; the migration marker row is exempt from retention.

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
)

// True-row keywords registered for evidence-events-table. Written rows carry
// EvidenceKeywordWritten as a keyword prefix (e.g.
// "evidence_event_written:dash_login_ok") so the keeper LIKE probe hits the
// registered keyword and the specific action keyword in one column.
const (
	EvidenceKeywordWritten  = "evidence_event_written"
	FlagAuditKeywordWritten = "flag_audit_written"
	EvidenceKeywordMigrated = "evidence_events_migrated"

	evidenceRetentionMS = 90 * 24 * 3600 * 1000
	evidenceMaxRows     = 20000
)

// FlagAudit is the flag-flip half of an evidence write, stored in flag_audit
// in the same transaction. Values are flag states only, never secrets
// (password gates record "on"/"off", not the password).
type FlagAudit struct {
	FlagName string `json:"flag_name"`
	OldValue string `json:"old_value"`
	NewValue string `json:"new_value"`
}

// EvidenceEvent is one evidence_events row. (RowID, Keyword, Revision) is the
// dedupe identity: replaying the same action at the same revision is a no-op
// and never overwrites the first value.
type EvidenceEvent struct {
	RowID     string     `json:"row_id"`
	Keyword   string     `json:"keyword"`
	Value     string     `json:"value"`
	Component string     `json:"component"`
	Revision  string     `json:"revision"`
	TS        int64      `json:"ts"`
	Flag      *FlagAudit `json:"flag,omitempty"`
}

func normalizeEvidenceEvent(in EvidenceEvent, now int64) (EvidenceEvent, error) {
	in.RowID = strings.TrimSpace(in.RowID)
	in.Keyword = strings.TrimSpace(in.Keyword)
	in.Value = strings.TrimSpace(in.Value)
	in.Component = strings.TrimSpace(in.Component)
	in.Revision = strings.TrimSpace(in.Revision)
	for _, f := range []struct {
		name string
		val  string
		max  int
	}{
		{"row_id", in.RowID, 256}, {"keyword", in.Keyword, 256},
		{"value", in.Value, 1024}, {"component", in.Component, 128},
		{"revision", in.Revision, 256},
	} {
		if len(f.val) == 0 || len(f.val) > f.max {
			return EvidenceEvent{}, fmt.Errorf("%w: evidence %s length", ErrInvalid, f.name)
		}
	}
	if in.Flag != nil {
		in.Flag.FlagName = strings.TrimSpace(in.Flag.FlagName)
		if len(in.Flag.FlagName) == 0 || len(in.Flag.FlagName) > 256 ||
			len(in.Flag.OldValue) > 512 || len(in.Flag.NewValue) > 512 {
			return EvidenceEvent{}, fmt.Errorf("%w: evidence flag_audit bounds", ErrInvalid)
		}
	}
	if in.TS <= 0 {
		in.TS = now
	}
	return in, nil
}

// appendEvidenceTx inserts ev (and its flag_audit row) inside tx. It reports
// whether the evidence row was newly inserted; dedupe replays insert nothing.
func appendEvidenceTx(ctx context.Context, tx *sql.Tx, ev EvidenceEvent) (bool, error) {
	res, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO evidence_events
		(row_id, keyword, value, component, revision, ts) VALUES (?, ?, ?, ?, ?, ?)`,
		ev.RowID, ev.Keyword, ev.Value, ev.Component, ev.Revision, ev.TS)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	if ev.Flag != nil {
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO flag_audit
			(row_id, keyword, flag_name, old_value, new_value, component, revision, ts)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			ev.RowID, FlagAuditKeywordWritten+":"+ev.Flag.FlagName, ev.Flag.FlagName,
			ev.Flag.OldValue, ev.Flag.NewValue, ev.Component, ev.Revision, ev.TS); err != nil {
			return false, err
		}
	}
	// Bounded table: 90-day retention (migration marker exempt) + row cap.
	cutoff := ev.TS - evidenceRetentionMS
	if _, err := tx.ExecContext(ctx, `DELETE FROM evidence_events
		WHERE ts < ? AND keyword NOT LIKE '%`+EvidenceKeywordMigrated+`%'`, cutoff); err != nil {
		return false, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM flag_audit WHERE ts < ?`, cutoff); err != nil {
		return false, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM evidence_events WHERE ts <
		(SELECT ts FROM evidence_events ORDER BY ts DESC LIMIT 1 OFFSET ?)`,
		evidenceMaxRows); err != nil {
		return false, err
	}
	return n > 0, nil
}

// checkpointWALBestEffort folds the WAL into the main DB file so immutable=1
// readers (keeper probe) see just-committed rows. Failure is non-fatal: the
// row is durable in the WAL and autocheckpoint will fold it later.
func (s *Store) checkpointWALBestEffort(ctx context.Context) {
	_, _ = s.db.ExecContext(ctx, `PRAGMA wal_checkpoint(PASSIVE)`)
}

// AppendEvidenceEvent writes one evidence row (plus flag_audit when Flag is
// set) in a single BEGIN IMMEDIATE transaction, then checkpoints the WAL.
func (s *Store) AppendEvidenceEvent(ctx context.Context, in EvidenceEvent) (bool, error) {
	if s.degraded != "" {
		return false, fmt.Errorf("bridgedb: degraded: %s", s.degraded)
	}
	ev, err := normalizeEvidenceEvent(in, s.nowMS())
	if err != nil {
		return false, err
	}
	var inserted bool
	err = s.WithTx(ctx, func(tx *sql.Tx) error {
		var err error
		inserted, err = appendEvidenceTx(ctx, tx, ev)
		return err
	})
	if err != nil {
		return false, err
	}
	s.checkpointWALBestEffort(ctx)
	return inserted, nil
}

// ListEvidenceEvents returns newest-first evidence rows. limit <= 0 defaults
// to 20; limits over 200 are rejected. An empty result is UNKNOWN/no
// evidence, never a synthetic hit.
func (s *Store) ListEvidenceEvents(ctx context.Context, limit int) ([]EvidenceEvent, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > 200 {
		return nil, fmt.Errorf("%w: evidence limit max 200", ErrInvalid)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT row_id, keyword, value, component, revision, ts
		FROM evidence_events ORDER BY ts DESC, row_id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]EvidenceEvent, 0, limit)
	for rows.Next() {
		var ev EvidenceEvent
		if err := rows.Scan(&ev.RowID, &ev.Keyword, &ev.Value, &ev.Component, &ev.Revision, &ev.TS); err != nil {
			return nil, err
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}

// RecordStartupEvidence is the enable/wiring entrance: a component starting
// at a revision self-reports its flag states (flag_audit, same tx per flag)
// and one wiring row. Dedupe by revision makes restarts at the same revision
// no-ops; a new revision writes fresh rows, which is the ancestry evidence
// that the new build is really running and wired.
func (s *Store) RecordStartupEvidence(ctx context.Context, component, revision string, flags map[string]string) error {
	component = strings.TrimSpace(component)
	if component == "" {
		return fmt.Errorf("%w: startup evidence component", ErrInvalid)
	}
	revision = strings.TrimSpace(revision)
	if revision == "" {
		revision = "dev"
	}
	names := make([]string, 0, len(flags))
	for name := range flags {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if _, err := s.AppendEvidenceEvent(ctx, EvidenceEvent{
			RowID:     "enable:" + component + ":" + name,
			Keyword:   EvidenceKeywordWritten + ":enable",
			Value:     name + "=" + flags[name],
			Component: component, Revision: revision,
			Flag: &FlagAudit{FlagName: name, NewValue: flags[name]},
		}); err != nil {
			return err
		}
	}
	_, err := s.AppendEvidenceEvent(ctx, EvidenceEvent{
		RowID:     "wiring:" + component,
		Keyword:   EvidenceKeywordWritten + ":wiring",
		Value:     "wired component=" + component,
		Component: component, Revision: revision,
	})
	return err
}
