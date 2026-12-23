package bridgedb

// Context-meter samples reuse the generic metrics_samples table, the same
// current-state channel used by relay wire counters. One row per
// (subject, metric, labels) is replaced atomically; no schema is added.

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
)

const ContextMetricSource = "context-meter"

var contextMetricName = regexp.MustCompile(`^[a-z][a-z0-9_.]{0,63}$`)
var contextMetricSubject = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$`)

// ContextMetric is one stored context measurement.
type ContextMetric struct {
	ObservedAtMS int64             `json:"observed_at_ms"`
	Subject      string            `json:"subject"`
	Metric       string            `json:"metric"`
	Value        float64           `json:"value"`
	Unit         string            `json:"unit,omitempty"`
	Labels       map[string]string `json:"labels,omitempty"`
}

type contextMetricKey struct{ subject, metric, labels string }

func normalizeContextMetrics(in []ContextMetric) ([]ContextMetric, error) {
	byKey := map[contextMetricKey]ContextMetric{}
	for _, m := range in {
		if m.ObservedAtMS <= 0 || !contextMetricSubject.MatchString(m.Subject) ||
			!contextMetricName.MatchString(m.Metric) || len(m.Unit) > 32 ||
			math.IsNaN(m.Value) || math.IsInf(m.Value, 0) {
			return nil, ErrInvalid
		}
		labels := m.Labels
		if labels == nil {
			labels = map[string]string{}
		}
		raw, err := json.Marshal(labels)
		if err != nil || len(raw) > 1024 {
			return nil, ErrInvalid
		}
		m.Labels = labels
		byKey[contextMetricKey{m.Subject, m.Metric, string(raw)}] = m
	}
	keys := make([]contextMetricKey, 0, len(byKey))
	for k := range byKey {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].subject != keys[j].subject {
			return keys[i].subject < keys[j].subject
		}
		if keys[i].metric != keys[j].metric {
			return keys[i].metric < keys[j].metric
		}
		return keys[i].labels < keys[j].labels
	})
	out := make([]ContextMetric, 0, len(keys))
	for _, k := range keys {
		out = append(out, byKey[k])
	}
	return out, nil
}

// ReplaceContextMetrics writes current-state samples. The observed timestamp
// may move forward on replacement; the identity key does not include it.
func (s *Store) ReplaceContextMetrics(ctx context.Context, observedAtMS int64, rows []ContextMetric) error {
	if s.degraded != "" {
		return ErrSchemaTooNew
	}
	if observedAtMS > 0 {
		for i := range rows {
			rows[i].ObservedAtMS = observedAtMS
		}
	}
	norm, err := normalizeContextMetrics(rows)
	if err != nil {
		return err
	}
	if len(norm) == 0 {
		return nil
	}
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		del, err := tx.PrepareContext(ctx, `DELETE FROM metrics_samples
			WHERE source=? AND subject=? AND metric=? AND labels_json=?`)
		if err != nil {
			return err
		}
		defer del.Close()
		ins, err := tx.PrepareContext(ctx, `INSERT INTO metrics_samples
			(observed_at,source,subject,metric,value,unit,labels_json) VALUES(?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer ins.Close()
		for _, m := range norm {
			labels, _ := json.Marshal(m.Labels)
			if _, err := del.ExecContext(ctx, ContextMetricSource, m.Subject, m.Metric, string(labels)); err != nil {
				return err
			}
			if _, err := ins.ExecContext(ctx, m.ObservedAtMS, ContextMetricSource, m.Subject, m.Metric, m.Value, m.Unit, string(labels)); err != nil {
				return err
			}
		}
		return nil
	})
}

// ContextMetrics reads current samples. sinceMS <= 0 means all retained rows.
func (s *Store) ContextMetrics(ctx context.Context, sinceMS int64) ([]ContextMetric, error) {
	if s.degraded != "" {
		return nil, ErrSchemaTooNew
	}
	if ctx == nil {
		ctx = context.Background()
	}
	q := `SELECT observed_at,subject,metric,value,unit,labels_json FROM metrics_samples
		WHERE source=?`
	args := []any{ContextMetricSource}
	if sinceMS > 0 {
		q += ` AND observed_at>=?`
		args = append(args, sinceMS)
	}
	q += ` ORDER BY observed_at, sample_id`
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ContextMetric
	for rows.Next() {
		var m ContextMetric
		var labels string
		if err := rows.Scan(&m.ObservedAtMS, &m.Subject, &m.Metric, &m.Value, &m.Unit, &labels); err != nil {
			return nil, err
		}
		if !contextMetricSubject.MatchString(m.Subject) || !contextMetricName.MatchString(m.Metric) ||
			math.IsNaN(m.Value) || math.IsInf(m.Value, 0) {
			return nil, fmt.Errorf("%w: bad context metric row", ErrInvalid)
		}
		if strings.TrimSpace(labels) != "" {
			if err := json.Unmarshal([]byte(labels), &m.Labels); err != nil {
				return nil, fmt.Errorf("%w: bad context metric labels", ErrInvalid)
			}
		}
		out = append(out, m)
	}
	return out, rows.Err()
}
