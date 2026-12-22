package bridgedb

// Shadow branch lifecycle journal and SLA metric rows.
//
// This is an append-only observation store: events are immutable evidence and
// metric rows are immutable determinations. Nothing here deletes a branch or
// changes broker/keeper behavior. The tables are aligned with the 7856
// branch_events / 7857 metrics vocabulary (repo, branch, head, kind, event
// time, state, reason code, timestamp source); the settlement report records
// the exact column mapping and the conflict surface if those lanes land with
// different names.

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/stickland1101/bridge/internal/branchlifecycle"
)

const (
	branchEventsDefaultLimit = 100
	branchEventsMaxLimit     = 1000
)

// BranchEvent is one immutable row of branch_events.
type BranchEvent struct {
	EventID      int64  `json:"event_id"`
	EventKey     string `json:"event_key"`
	Repo         string `json:"repo"`
	Branch       string `json:"branch"`
	HeadSHA      string `json:"head_sha"`
	Kind         string `json:"kind"`
	EventAtMS    int64  `json:"event_at_ms"`
	EventSource  string `json:"event_source"`
	PayloadJSON  string `json:"payload_json"`
	RecordedAtMS int64  `json:"recorded_at_ms"`
}

// BranchEventInput appends one event. EventKey is derived from the content when
// empty, so a retry of the same observation is idempotent. RecordedAtMS is the
// ingestion time and never the SLA clock.
type BranchEventInput struct {
	EventKey     string
	Repo         string
	Branch       string
	HeadSHA      string
	Kind         string
	EventAtMS    int64
	EventSource  string
	PayloadJSON  string
	RecordedAtMS int64
}

// BranchSLAMetric is one immutable row of branch_sla_metrics.
type BranchSLAMetric struct {
	MetricID     string `json:"metric_id"`
	Repo         string `json:"repo"`
	Branch       string `json:"branch"`
	HeadSHA      string `json:"head_sha"`
	State        string `json:"state"`
	ReasonCode   string `json:"reason_code"`
	AnchorKind   string `json:"anchor_kind"`
	AnchorAtMS   int64  `json:"anchor_at_ms"`
	AnchorSource string `json:"anchor_source"`
	AgeMS        int64  `json:"age_ms"`
	HasAge       bool   `json:"has_age"`
	EventCount   int    `json:"event_count"`
	PolicyJSON   string `json:"policy_json"`
	PayloadJSON  string `json:"payload_json"`
	ComputedAtMS int64  `json:"computed_at_ms"`
}

// BranchSLAMetricInput appends one determination. MetricID is derived when
// empty so an identical retry is idempotent; a changed age or state produces a
// new row instead of rewriting history.
type BranchSLAMetricInput struct {
	MetricID     string
	Repo         string
	Branch       string
	HeadSHA      string
	State        string
	ReasonCode   string
	AnchorKind   string
	AnchorAtMS   int64
	AnchorSource string
	AgeMS        int64
	HasAge       bool
	EventCount   int
	PolicyJSON   string
	PayloadJSON  string
	ComputedAtMS int64
}

// BranchEventQuery filters the append-only journal.
type BranchEventQuery struct {
	Repo    string
	Branch  string
	SinceMS int64
	Limit   int
}

// BranchSLAMetricQuery filters the shadow metric rows.
type BranchSLAMetricQuery struct {
	Repo    string
	Branch  string
	SinceMS int64
	Limit   int
}

// AppendBranchEvent inserts an event once. It returns inserted=false when the
// same event_key already exists with identical content and ErrConflict when the
// key is reused for different content.
func (s *Store) AppendBranchEvent(ctx context.Context, in BranchEventInput) (BranchEvent, bool, error) {
	in.Repo = strings.TrimSpace(in.Repo)
	in.Branch = strings.TrimSpace(in.Branch)
	in.HeadSHA = strings.TrimSpace(in.HeadSHA)
	in.Kind = strings.TrimSpace(in.Kind)
	in.EventSource = strings.TrimSpace(in.EventSource)
	if in.Branch == "" || len(in.Branch) > 512 {
		return BranchEvent{}, false, fmt.Errorf("%w: branch is required (<=512)", ErrInvalid)
	}
	if !branchlifecycle.ValidEventKind(in.Kind) {
		return BranchEvent{}, false, fmt.Errorf("%w: kind %q is outside the closed event set", ErrInvalid, in.Kind)
	}
	if in.EventAtMS <= 0 {
		return BranchEvent{}, false, fmt.Errorf("%w: event_at_ms must be positive", ErrInvalid)
	}
	if len(in.HeadSHA) > 64 || len(in.EventSource) > 128 {
		return BranchEvent{}, false, fmt.Errorf("%w: head/source too long", ErrInvalid)
	}
	if in.PayloadJSON == "" {
		in.PayloadJSON = "{}"
	}
	if !json.Valid([]byte(in.PayloadJSON)) || len(in.PayloadJSON) > 8192 {
		return BranchEvent{}, false, fmt.Errorf("%w: payload_json must be valid JSON <=8192 bytes", ErrInvalid)
	}
	if in.RecordedAtMS == 0 {
		in.RecordedAtMS = s.nowMS()
	}
	if in.EventKey == "" {
		in.EventKey = branchEventKey(in)
	}

	var out BranchEvent
	inserted := false
	err := s.WithTx(ctx, func(tx *sql.Tx) error {
		row := tx.QueryRowContext(ctx, `SELECT event_id,event_key,repo,branch,head_sha,kind,event_at_ms,event_source,payload_json,recorded_at_ms FROM branch_events WHERE event_key=?`, in.EventKey)
		existing, err := scanBranchEvent(row)
		if err == nil {
			if existing.Repo != in.Repo || existing.Branch != in.Branch || existing.HeadSHA != in.HeadSHA ||
				existing.Kind != in.Kind || existing.EventAtMS != in.EventAtMS ||
				existing.EventSource != in.EventSource || existing.PayloadJSON != in.PayloadJSON {
				return fmt.Errorf("%w: event_key %q already records different content", ErrConflict, in.EventKey)
			}
			out = existing
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		res, err := tx.ExecContext(ctx, `INSERT INTO branch_events(event_key,repo,branch,head_sha,kind,event_at_ms,event_source,payload_json,recorded_at_ms) VALUES(?,?,?,?,?,?,?,?,?)`,
			in.EventKey, in.Repo, in.Branch, in.HeadSHA, in.Kind, in.EventAtMS, in.EventSource, in.PayloadJSON, in.RecordedAtMS)
		if err != nil {
			return err
		}
		id, err := res.LastInsertId()
		if err != nil {
			return err
		}
		out = BranchEvent{
			EventID: id, EventKey: in.EventKey, Repo: in.Repo, Branch: in.Branch, HeadSHA: in.HeadSHA,
			Kind: in.Kind, EventAtMS: in.EventAtMS, EventSource: in.EventSource,
			PayloadJSON: in.PayloadJSON, RecordedAtMS: in.RecordedAtMS,
		}
		inserted = true
		return nil
	})
	return out, inserted, err
}

// QueryBranchEvents returns events ordered by event time, then id. It is a
// read-only shadow query; no production path calls it yet.
func (s *Store) QueryBranchEvents(ctx context.Context, q BranchEventQuery) ([]BranchEvent, error) {
	limit := q.Limit
	if limit <= 0 {
		limit = branchEventsDefaultLimit
	}
	if limit > branchEventsMaxLimit {
		limit = branchEventsMaxLimit
	}
	where := []string{"1=1"}
	args := []any{}
	if q.Repo != "" {
		where = append(where, "repo=?")
		args = append(args, q.Repo)
	}
	if q.Branch != "" {
		where = append(where, "branch=?")
		args = append(args, q.Branch)
	}
	if q.SinceMS > 0 {
		where = append(where, "event_at_ms>=?")
		args = append(args, q.SinceMS)
	}
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, `SELECT event_id,event_key,repo,branch,head_sha,kind,event_at_ms,event_source,payload_json,recorded_at_ms FROM branch_events WHERE `+strings.Join(where, " AND ")+` ORDER BY event_at_ms,event_id LIMIT ?`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []BranchEvent
	for rows.Next() {
		e, err := scanBranchEvent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// AppendBranchSLAMetric inserts one immutable determination.
func (s *Store) AppendBranchSLAMetric(ctx context.Context, in BranchSLAMetricInput) (BranchSLAMetric, bool, error) {
	in.Repo = strings.TrimSpace(in.Repo)
	in.Branch = strings.TrimSpace(in.Branch)
	in.HeadSHA = strings.TrimSpace(in.HeadSHA)
	in.State = strings.TrimSpace(in.State)
	in.ReasonCode = strings.TrimSpace(in.ReasonCode)
	in.AnchorKind = strings.TrimSpace(in.AnchorKind)
	in.AnchorSource = strings.TrimSpace(in.AnchorSource)
	if in.Branch == "" || len(in.Branch) > 512 {
		return BranchSLAMetric{}, false, fmt.Errorf("%w: branch is required (<=512)", ErrInvalid)
	}
	if in.State == "" || in.ReasonCode == "" {
		return BranchSLAMetric{}, false, fmt.Errorf("%w: state and reason_code are required", ErrInvalid)
	}
	if in.AgeMS < 0 || in.AnchorAtMS < 0 {
		return BranchSLAMetric{}, false, fmt.Errorf("%w: age/anchor must not be negative", ErrInvalid)
	}
	if in.PolicyJSON == "" {
		in.PolicyJSON = "{}"
	}
	if in.PayloadJSON == "" {
		in.PayloadJSON = "{}"
	}
	if !json.Valid([]byte(in.PolicyJSON)) || !json.Valid([]byte(in.PayloadJSON)) {
		return BranchSLAMetric{}, false, fmt.Errorf("%w: policy/payload must be valid JSON", ErrInvalid)
	}
	if in.ComputedAtMS == 0 {
		in.ComputedAtMS = s.nowMS()
	}
	if in.MetricID == "" {
		in.MetricID = branchMetricKey(in)
	}
	out := BranchSLAMetric{
		MetricID: in.MetricID, Repo: in.Repo, Branch: in.Branch, HeadSHA: in.HeadSHA,
		State: in.State, ReasonCode: in.ReasonCode, AnchorKind: in.AnchorKind,
		AnchorAtMS: in.AnchorAtMS, AnchorSource: in.AnchorSource, AgeMS: in.AgeMS,
		HasAge: in.HasAge, EventCount: in.EventCount, PolicyJSON: in.PolicyJSON,
		PayloadJSON: in.PayloadJSON, ComputedAtMS: in.ComputedAtMS,
	}
	res, err := s.db.ExecContext(ctx, `INSERT OR IGNORE INTO branch_sla_metrics(metric_id,repo,branch,head_sha,state,reason_code,anchor_kind,anchor_at_ms,anchor_source,age_ms,has_age,event_count,policy_json,payload_json,computed_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		out.MetricID, out.Repo, out.Branch, out.HeadSHA, out.State, out.ReasonCode,
		out.AnchorKind, out.AnchorAtMS, out.AnchorSource, out.AgeMS, boolInt(out.HasAge),
		out.EventCount, out.PolicyJSON, out.PayloadJSON, out.ComputedAtMS)
	if err != nil {
		return BranchSLAMetric{}, false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return BranchSLAMetric{}, false, err
	}
	return out, n > 0, nil
}

// QueryBranchSLAMetrics returns metric rows newest first.
func (s *Store) QueryBranchSLAMetrics(ctx context.Context, q BranchSLAMetricQuery) ([]BranchSLAMetric, error) {
	limit := q.Limit
	if limit <= 0 {
		limit = branchEventsDefaultLimit
	}
	if limit > branchEventsMaxLimit {
		limit = branchEventsMaxLimit
	}
	where := []string{"1=1"}
	args := []any{}
	if q.Repo != "" {
		where = append(where, "repo=?")
		args = append(args, q.Repo)
	}
	if q.Branch != "" {
		where = append(where, "branch=?")
		args = append(args, q.Branch)
	}
	if q.SinceMS > 0 {
		where = append(where, "computed_at_ms>=?")
		args = append(args, q.SinceMS)
	}
	args = append(args, limit)
	rows, err := s.db.QueryContext(ctx, `SELECT metric_id,repo,branch,head_sha,state,reason_code,anchor_kind,anchor_at_ms,anchor_source,age_ms,has_age,event_count,policy_json,payload_json,computed_at_ms FROM branch_sla_metrics WHERE `+strings.Join(where, " AND ")+` ORDER BY computed_at_ms DESC,metric_id LIMIT ?`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []BranchSLAMetric
	for rows.Next() {
		var m BranchSLAMetric
		var hasAge int
		if err := rows.Scan(&m.MetricID, &m.Repo, &m.Branch, &m.HeadSHA, &m.State, &m.ReasonCode,
			&m.AnchorKind, &m.AnchorAtMS, &m.AnchorSource, &m.AgeMS, &hasAge, &m.EventCount,
			&m.PolicyJSON, &m.PayloadJSON, &m.ComputedAtMS); err != nil {
			return nil, err
		}
		m.HasAge = hasAge != 0
		out = append(out, m)
	}
	return out, rows.Err()
}

type branchEventScanner interface {
	Scan(dest ...any) error
}

func scanBranchEvent(row branchEventScanner) (BranchEvent, error) {
	var e BranchEvent
	err := row.Scan(&e.EventID, &e.EventKey, &e.Repo, &e.Branch, &e.HeadSHA, &e.Kind,
		&e.EventAtMS, &e.EventSource, &e.PayloadJSON, &e.RecordedAtMS)
	return e, err
}

func branchEventKey(in BranchEventInput) string {
	sum := sha256.Sum256([]byte(strings.Join([]string{
		in.Repo, in.Branch, in.HeadSHA, in.Kind,
		fmt.Sprintf("%d", in.EventAtMS), in.EventSource, in.PayloadJSON,
	}, "\x00")))
	return "be_" + hex.EncodeToString(sum[:])
}

func branchMetricKey(in BranchSLAMetricInput) string {
	sum := sha256.Sum256([]byte(strings.Join([]string{
		in.Repo, in.Branch, in.HeadSHA, in.State, in.ReasonCode, in.AnchorKind,
		fmt.Sprintf("%d", in.AnchorAtMS), in.AnchorSource, fmt.Sprintf("%d", in.AgeMS),
		fmt.Sprintf("%t", in.HasAge), fmt.Sprintf("%d", in.EventCount),
		in.PolicyJSON, in.PayloadJSON, fmt.Sprintf("%d", in.ComputedAtMS),
	}, "\x00")))
	return "bsm_" + hex.EncodeToString(sum[:])
}
