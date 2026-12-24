package bridgedb

import (
	"context"
	"database/sql"
	"encoding/json"
	"sort"
)

// K-C reconciler-lite (taskbook-B6 slimmed, OPT2-A): replay reconciliation,
// stall dual criteria, funnel counts, QAT-min [done,FPY,escape] projection.
// Shadow-only reader: anomalies are reported, projections are never
// auto-fixed, nothing is killed or dispatched. Detector writes no
// root_cause/confidence. Missing data stays UNKNOWN (nil rates), never 0.

type ReconcileLiteConfig struct {
	NowMs            int64
	NoHandleAfterMs  int64 // stall criterion 1: no new handle
	InStateTooLongMs int64 // stall criterion 2: dwell in state
	UnknownTTLMs     int64 // non-terminal task missing intent_at beyond TTL
	ActiveHandles    map[string]bool // dual-snapshot growth: long-tool exemption
}

type ReconcileAnomaly struct {
	TaskID string `json:"task_id"`
	Kind   string `json:"kind"` // replay_mismatch|stall_no_handle|stall_in_state_too_long|unknown_over_ttl
	Detail string `json:"detail"`
	Owner  string `json:"owner,omitempty"`
}

type FunnelCounts struct {
	StateCounts    map[string]int   `json:"state_counts"`
	OldestAgeMs    map[string]int64 `json:"oldest_age_ms"`
	StallGE2       int              `json:"stall_ge2"`
	UnknownOverTTL int              `json:"unknown_over_ttl"`
	Total          int              `json:"total"`
}

type QATMin struct {
	Done         int      `json:"done"` // merged+eval pass+canary event chain, machine-judged
	FPY          *float64 `json:"fpy,omitempty"`
	EscapeRate   *float64 `json:"escape_rate,omitempty"`
	Completeness float64  `json:"completeness"` // weight+intent_at fill rate; <0.95 => rates nil
}

type ReconcileLiteReport struct {
	Anomalies []ReconcileAnomaly `json:"anomalies"`
	Frozen    []string           `json:"frozen"` // replay mismatch: freeze, never auto-fix
	Funnel    FunnelCounts       `json:"funnel"`
	QAT       QATMin             `json:"qat"`
}

func (s *Store) ReconcileLite(ctx context.Context, cfg ReconcileLiteConfig) (ReconcileLiteReport, error) {
	if cfg.NoHandleAfterMs == 0 {
		cfg.NoHandleAfterMs = 30 * 60 * 1000
	}
	if cfg.InStateTooLongMs == 0 {
		cfg.InStateTooLongMs = 2 * 3600 * 1000
	}
	if cfg.UnknownTTLMs == 0 {
		cfg.UnknownTTLMs = 24 * 3600 * 1000
	}
	rep := ReconcileLiteReport{Funnel: FunnelCounts{
		StateCounts: map[string]int{}, OldestAgeMs: map[string]int64{}}}
	rows, err := s.db.QueryContext(ctx, `SELECT task_id, state, COALESCE(claim_owner,''),
		COALESCE(state_since,0), last_handle_at, intent_at, weight, COALESCE(stall_count,0),
		COALESCE(stall_policy,''), created_at FROM tasks`)
	if err != nil {
		return rep, err
	}
	type taskRow struct {
		id, state, owner, stallPolicy string
		stateSince, createdAt         int64
		lastHandle, intentAt          sql.NullInt64
		weight                        sql.NullFloat64
		stallCount                    int
	}
	var tasks []taskRow
	for rows.Next() {
		var t taskRow
		if err := rows.Scan(&t.id, &t.state, &t.owner, &t.stateSince, &t.lastHandle,
			&t.intentAt, &t.weight, &t.stallCount, &t.stallPolicy, &t.createdAt); err != nil {
			rows.Close()
			return rep, err
		}
		tasks = append(tasks, t)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return rep, err
	}

	complete := 0
	for _, t := range tasks {
		rep.Funnel.Total++
		rep.Funnel.StateCounts[t.state]++
		born := t.createdAt
		if t.intentAt.Valid && t.intentAt.Int64 > 0 {
			born = t.intentAt.Int64
		}
		if age := cfg.NowMs - born; age > rep.Funnel.OldestAgeMs[t.state] {
			rep.Funnel.OldestAgeMs[t.state] = age
		}
		if t.stallCount >= 2 {
			rep.Funnel.StallGE2++
		}
		if t.weight.Valid && t.intentAt.Valid {
			complete++
		}
		terminal := t.state == TaskStateDone
		if !terminal && !t.intentAt.Valid && cfg.NowMs-born > cfg.UnknownTTLMs {
			rep.Funnel.UnknownOverTTL++
			rep.Anomalies = append(rep.Anomalies, ReconcileAnomaly{
				TaskID: t.id, Kind: "unknown_over_ttl", Owner: t.owner,
				Detail: "intent_at missing beyond TTL"})
		}
		// Replay reconciliation: last to_state event vs projection.
		replayed, err := s.ReplayTaskState(ctx, t.id)
		if err != nil {
			return rep, err
		}
		if replayed != "" && replayed != t.state {
			rep.Frozen = append(rep.Frozen, t.id)
			rep.Anomalies = append(rep.Anomalies, ReconcileAnomaly{
				TaskID: t.id, Kind: "replay_mismatch", Owner: t.owner,
				Detail: "projection=" + t.state + " replay=" + replayed})
		}
		// Stall dual criteria; parked/snooze exempt; never auto-kill.
		if t.state == TaskStateRunning && t.stallPolicy != "snooze" {
			if !cfg.ActiveHandles[t.id] &&
				(!t.lastHandle.Valid || cfg.NowMs-t.lastHandle.Int64 > cfg.NoHandleAfterMs) {
				rep.Anomalies = append(rep.Anomalies, ReconcileAnomaly{
					TaskID: t.id, Kind: "stall_no_handle", Owner: t.owner,
					Detail: "no new handle beyond threshold"})
			}
			if t.stateSince > 0 && cfg.NowMs-t.stateSince > cfg.InStateTooLongMs {
				rep.Anomalies = append(rep.Anomalies, ReconcileAnomaly{
					TaskID: t.id, Kind: "stall_in_state_too_long", Owner: t.owner,
					Detail: "dwell beyond threshold"})
			}
		}
	}
	if rep.Funnel.Total > 0 {
		rep.QAT.Completeness = float64(complete) / float64(rep.Funnel.Total)
	}

	// QAT-min projection from events only.
	done, err := s.qatDoneCount(ctx)
	if err != nil {
		return rep, err
	}
	rep.QAT.Done = done
	if rep.QAT.Completeness >= 0.95 {
		fpy, err := s.qatFPY(ctx)
		if err != nil {
			return rep, err
		}
		rep.QAT.FPY = fpy
		if done > 0 {
			var esc int
			if err := s.db.QueryRowContext(ctx, `SELECT COUNT(DISTINCT task_id) FROM task_events
				WHERE kind='escape_attributed'`).Scan(&esc); err != nil {
				return rep, err
			}
			r := float64(esc) / float64(done)
			rep.QAT.EscapeRate = &r
		}
	}
	sort.Slice(rep.Anomalies, func(i, j int) bool {
		if rep.Anomalies[i].TaskID != rep.Anomalies[j].TaskID {
			return rep.Anomalies[i].TaskID < rep.Anomalies[j].TaskID
		}
		return rep.Anomalies[i].Kind < rep.Anomalies[j].Kind
	})
	return rep, nil
}

// qatDoneCount: state=done AND merged AND canary_health events exist.
// Fake DONE (projection only) never counts.
func (s *Store) qatDoneCount(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM tasks t WHERE t.state='done'
		AND EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=t.task_id AND e.kind='merged')
		AND EXISTS(SELECT 1 FROM task_events e WHERE e.task_id=t.task_id AND e.kind='canary_health')`).Scan(&n)
	return n, err
}

// qatFPY: first eval_verdict per task, pass/(pass+fail); nil if no verdicts.
func (s *Store) qatFPY(ctx context.Context) (*float64, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT task_id, payload_json FROM task_events
		WHERE kind='eval_verdict' ORDER BY event_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := map[string]bool{}
	pass, total := 0, 0
	for rows.Next() {
		var id, payload string
		if err := rows.Scan(&id, &payload); err != nil {
			return nil, err
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		var p struct {
			Verdict string `json:"verdict"`
		}
		if json.Unmarshal([]byte(payload), &p) != nil {
			continue
		}
		if p.Verdict == "pass" || p.Verdict == "fail" {
			total++
			if p.Verdict == "pass" {
				pass++
			}
		}
	}
	if err := rows.Err(); err != nil || total == 0 {
		return nil, err
	}
	r := float64(pass) / float64(total)
	return &r, nil
}
