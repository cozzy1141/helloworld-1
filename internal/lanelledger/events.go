package lanelledger

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// LaneEvent is one append-only lane journal row. It records decisions that
// would otherwise be silently lost (illegal transitions, source joins,
// heartbeat/settlement classifications).
type LaneEvent struct {
	EventID    int64          `json:"event_id"`
	LaneID     string         `json:"lane_id"`
	Kind       string         `json:"kind"`
	FromState  string         `json:"from_state,omitempty"`
	ToState    string         `json:"to_state,omitempty"`
	Source     string         `json:"source,omitempty"`
	ExternalID string         `json:"external_id,omitempty"`
	Reason     string         `json:"reason,omitempty"`
	Payload    map[string]any `json:"payload,omitempty"`
	CreatedAt  int64          `json:"created_at"`
	// Aggregate kinds (illegal_transition, activity_after_terminal) collapse
	// repeats into one row: RepeatCount occurrences between FirstSeen and
	// LastSeen (unix ms). Append-only kinds always report 1/CreatedAt/CreatedAt.
	RepeatCount int64 `json:"repeat_count,omitempty"`
	FirstSeen   int64 `json:"first_seen,omitempty"`
	LastSeen    int64 `json:"last_seen,omitempty"`
}

// aggregateLaneEventKinds are journal kinds reconcile re-emits every pass
// while the condition holds; they upsert instead of appending (1.486M
// duplicate rows for 207 lanes in production, 2026-12-24).
var aggregateLaneEventKinds = map[string]bool{
	"illegal_transition":      true,
	"activity_after_terminal": true,
}

// maxLaneEventsPerLane is the Temporal-style hard ceiling on journal rows
// per lane. Derived kinds (reconciler bookkeeping) stop appending at the
// ceiling so a new flood shape cannot regrow the table unbounded; essential
// lifecycle kinds always record. Stock above the ceiling is the aggregate
// migration's job, not this breaker.
var maxLaneEventsPerLane = 10000

var derivedLaneEventKinds = map[string]bool{
	"illegal_transition": true, "activity_after_terminal": true,
	"disposition": true, "requeue": true,
}

// AppendLaneEvent records one lane journal event. Empty lane id/kind is
// rejected; reason and payload are bounded by the schema.
func (l *Ledger) AppendLaneEvent(ctx context.Context, e LaneEvent) (int64, error) {
	e.LaneID = strings.TrimSpace(e.LaneID)
	e.Kind = strings.TrimSpace(e.Kind)
	if e.LaneID == "" || e.Kind == "" {
		return 0, fmt.Errorf("%w: lane event needs lane_id and kind", ErrInvalid)
	}
	if e.CreatedAt <= 0 {
		e.CreatedAt = l.nowMS()
	}
	if derivedLaneEventKinds[e.Kind] && maxLaneEventsPerLane > 0 {
		var n int
		if err := l.store.SQL().QueryRowContext(ctx,
			`SELECT count(*) FROM lane_events WHERE lane_id=?`, e.LaneID).Scan(&n); err == nil &&
			n >= maxLaneEventsPerLane {
			return 0, nil // circuit breaker: derived event dropped at ceiling
		}
	}
	payload := "{}"
	if len(e.Payload) > 0 {
		if b, err := json.Marshal(e.Payload); err == nil {
			payload = string(b)
		}
	}
	if aggregateLaneEventKinds[e.Kind] {
		_, err := l.store.SQL().ExecContext(ctx, `INSERT INTO lane_events(
			lane_id,kind,from_state,to_state,source,external_id,reason,payload_json,created_at,repeat_count,first_seen,last_seen)
			VALUES(?,?,?,?,?,?,?,?,?,1,?,?)
			ON CONFLICT(lane_id,kind,from_state,to_state)
			WHERE kind IN ('illegal_transition','activity_after_terminal')
			DO UPDATE SET repeat_count=repeat_count+1, last_seen=excluded.last_seen,
				reason=excluded.reason, source=excluded.source,
				external_id=excluded.external_id, payload_json=excluded.payload_json`,
			e.LaneID, e.Kind, e.FromState, e.ToState, e.Source, e.ExternalID, e.Reason, payload, e.CreatedAt, e.CreatedAt, e.CreatedAt)
		if err != nil {
			return 0, fmt.Errorf("lanelledger: aggregate lane event: %w", err)
		}
		var id int64
		err = l.store.SQL().QueryRowContext(ctx, `SELECT event_id FROM lane_events
			WHERE lane_id=? AND kind=? AND from_state=? AND to_state=?`,
			e.LaneID, e.Kind, e.FromState, e.ToState).Scan(&id)
		if err != nil {
			return 0, fmt.Errorf("lanelledger: read aggregated lane event: %w", err)
		}
		return id, nil
	}
	res, err := l.store.SQL().ExecContext(ctx, `INSERT INTO lane_events(
		lane_id,kind,from_state,to_state,source,external_id,reason,payload_json,created_at,repeat_count,first_seen,last_seen)
		VALUES(?,?,?,?,?,?,?,?,?,1,?,?)`,
		e.LaneID, e.Kind, e.FromState, e.ToState, e.Source, e.ExternalID, e.Reason, payload, e.CreatedAt, e.CreatedAt, e.CreatedAt)
	if err != nil {
		return 0, fmt.Errorf("lanelledger: append lane event: %w", err)
	}
	return res.LastInsertId()
}

// ListLaneEvents reads the newest events for a lane (all lanes when empty).
func (l *Ledger) ListLaneEvents(ctx context.Context, laneID string, limit int) ([]LaneEvent, error) {
	if limit <= 0 || limit > 1000 {
		limit = 100
	}
	q := `SELECT event_id,lane_id,kind,from_state,to_state,source,external_id,reason,payload_json,created_at,repeat_count,first_seen,last_seen FROM lane_events`
	args := []any{}
	if strings.TrimSpace(laneID) != "" {
		q += ` WHERE lane_id=?`
		args = append(args, strings.TrimSpace(laneID))
	}
	q += ` ORDER BY event_id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := l.store.SQL().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("lanelledger: list lane events: %w", err)
	}
	defer rows.Close()
	out := make([]LaneEvent, 0)
	for rows.Next() {
		var e LaneEvent
		var payload string
		if err := rows.Scan(&e.EventID, &e.LaneID, &e.Kind, &e.FromState, &e.ToState,
			&e.Source, &e.ExternalID, &e.Reason, &payload, &e.CreatedAt,
			&e.RepeatCount, &e.FirstSeen, &e.LastSeen); err != nil {
			return nil, err
		}
		e.Payload = unmarshalMap(payload)
		out = append(out, e)
	}
	return out, rows.Err()
}
