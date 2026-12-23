package bridgedb

// Per-face relay wire counters live in the existing generic metrics_samples
// table. They are current-state samples: one row per (pool, group, face,
// epoch), replaced atomically on each relay observation. No schema or table is
// added, and relay_groups keeps its 4KiB metadata bound.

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

const RelayWireSource = "relay-wire"

var relayWireFace = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)

// RelayWire is one group's per-face byte counters as carried by the relay
// snapshot. Faces is a map so new wire faces do not require a schema change.
// A face present with value 0 is an observed zero; an absent face is unknown.
type RelayWire struct {
	Port  int               `json:"port"`
	Pool  string            `json:"pool,omitempty"`
	Mode  string            `json:"mode,omitempty"`
	Epoch string            `json:"epoch,omitempty"`
	Faces map[string]uint64 `json:"faces,omitempty"`
}

// RelayWireMetric is one stored face sample read back from metrics_samples.
type RelayWireMetric struct {
	ObservedAtMS int64  `json:"observed_at_ms"`
	Pool         string `json:"pool"`
	Group        string `json:"group"`
	Face         string `json:"face"`
	Mode         string `json:"mode,omitempty"`
	Epoch        string `json:"epoch,omitempty"`
	Bytes        uint64 `json:"bytes"`
}

type relayWireLabels struct {
	Group string `json:"group"`
	Mode  string `json:"mode,omitempty"`
	Epoch string `json:"epoch,omitempty"`
}

func normalizeRelayWire(in []RelayWire, groups []ObservedRelayGroup) ([]RelayWire, error) {
	if len(in) == 0 {
		return nil, nil
	}
	if len(in) > maxRelaySnapshotGroups {
		return nil, ErrInvalid
	}
	ports := make(map[int]bool, len(groups))
	for _, g := range groups {
		ports[g.Port] = true
	}
	seen := make(map[int]bool, len(in))
	out := make([]RelayWire, 0, len(in))
	for _, w := range in {
		w.Pool = strings.ToLower(strings.TrimSpace(w.Pool))
		w.Mode = strings.TrimSpace(w.Mode)
		w.Epoch = strings.TrimSpace(w.Epoch)
		if !ports[w.Port] || seen[w.Port] {
			return nil, ErrInvalid
		}
		seen[w.Port] = true
		if w.Pool != "" && !relayAlias.MatchString(w.Pool) {
			return nil, ErrInvalid
		}
		if len(w.Mode) > 32 || len(w.Epoch) > 128 || len(w.Faces) > 32 {
			return nil, ErrInvalid
		}
		faces := make(map[string]uint64, len(w.Faces))
		for face, bytes := range w.Faces {
			if !relayWireFace.MatchString(face) {
				return nil, ErrInvalid
			}
			faces[face] = bytes
		}
		w.Faces = faces
		raw, _ := json.Marshal(w)
		if len(raw) > 8<<10 {
			return nil, ErrInvalid
		}
		out = append(out, w)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Port < out[j].Port })
	return out, nil
}

func writeRelayWireTx(ctx context.Context, tx *sql.Tx, observedAtMS int64, wires []RelayWire) error {
	if len(wires) == 0 {
		return nil
	}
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
	for _, w := range wires {
		pool := w.Pool
		if pool == "" {
			pool = "unknown"
		}
		for face, bytes := range w.Faces {
			labels, err := json.Marshal(relayWireLabels{Group: fmt.Sprintf("%d", w.Port), Mode: w.Mode, Epoch: w.Epoch})
			if err != nil || len(labels) > 1024 {
				return ErrInvalid
			}
			metric := "wire." + face
			if _, err := del.ExecContext(ctx, RelayWireSource, pool, metric, string(labels)); err != nil {
				return err
			}
			if _, err := ins.ExecContext(ctx, observedAtMS, RelayWireSource, pool, metric, float64(bytes), "bytes", string(labels)); err != nil {
				return err
			}
		}
	}
	return nil
}

// ReplaceRelayWire records a current-state wire snapshot outside the
// relay_groups transaction (the direct relay-status writer path). The owner
// path calls writeRelayWireTx inside PublishRelaySnapshot instead.
func (s *Store) ReplaceRelayWire(ctx context.Context, observedAtMS int64, wires []RelayWire) error {
	if s.degraded != "" {
		return ErrSchemaTooNew
	}
	if len(wires) == 0 {
		return nil
	}
	if observedAtMS <= 0 {
		return ErrInvalid
	}
	return s.WithTx(ctx, func(tx *sql.Tx) error {
		return writeRelayWireTx(ctx, tx, observedAtMS, wires)
	})
}

// RelayWireMetrics reads the current per-face samples. sinceMS <= 0 means all
// retained epochs; the caller collapses to the newest row per key.
func (s *Store) RelayWireMetrics(ctx context.Context, sinceMS int64) ([]RelayWireMetric, error) {
	if s.degraded != "" {
		return nil, ErrSchemaTooNew
	}
	if ctx == nil {
		ctx = context.Background()
	}
	q := `SELECT observed_at,subject,metric,value,labels_json FROM metrics_samples
		WHERE source=? AND metric LIKE 'wire.%'`
	args := []any{RelayWireSource}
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
	var out []RelayWireMetric
	for rows.Next() {
		var m RelayWireMetric
		var metric, labels string
		var value float64
		if err := rows.Scan(&m.ObservedAtMS, &m.Pool, &metric, &value, &labels); err != nil {
			return nil, err
		}
		m.Face = strings.TrimPrefix(metric, "wire.")
		if !strings.HasPrefix(metric, "wire.") || !relayWireFace.MatchString(m.Face) || value < 0 || value != math.Trunc(value) {
			return nil, ErrInvalid
		}
		m.Bytes = uint64(value)
		var l relayWireLabels
		if err := json.Unmarshal([]byte(labels), &l); err != nil || l.Group == "" {
			return nil, ErrInvalid
		}
		m.Group, m.Mode, m.Epoch = l.Group, l.Mode, l.Epoch
		out = append(out, m)
	}
	return out, rows.Err()
}
