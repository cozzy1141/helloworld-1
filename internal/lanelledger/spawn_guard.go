package lanelledger

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
)

// Spawn true-row guard (Go port of scripts/spawn-true-row-guard.py):
// dual-caliber consecutive-20 zero spawn-cancelled (canary streak +
// terminal zero streak), successor ticket -> new external true rows,
// cancelled rate over the known mature denominator. Missing data is
// UNKNOWN, never 0. The live dual-snapshot section stays in the python
// judge (needs two snapshots); the tick verdict covers canary20 +
// successor, same as the script without snapshots.

const SpawnGuardSource = "spawn-guard"

type SuccessorCounts struct {
	Tickets      int `json:"tickets"`
	Queued       int `json:"queued"`
	WithExternal int `json:"with_external"`
}

type SpawnGuard struct {
	Known          bool            `json:"known"`
	Verdict        string          `json:"verdict"` // PASS | FAIL | UNKNOWN
	Reasons        []string        `json:"reasons,omitempty"`
	GeneratedAtMS  int64           `json:"generated_at_ms"`
	WindowN        int             `json:"window_n"`
	Streak         *int            `json:"streak,omitempty"`
	TerminalStreak *int            `json:"terminal_streak,omitempty"`
	CancelledRate  *float64        `json:"cancelled_rate,omitempty"`
	Successor      SuccessorCounts `json:"successor"`
}

func ComputeSpawnGuard(canary SpawnCanaryProbe, terminalStreak int, succ SuccessorCounts, generatedAtMS int64) SpawnGuard {
	n := canary.WindowN
	if n <= 0 {
		n = DefaultSpawnCanaryWindow
	}
	g := SpawnGuard{Verdict: "UNKNOWN", GeneratedAtMS: generatedAtMS, WindowN: n, Successor: succ}
	if !canary.Known || canary.ConsecutiveZeroCancelled == nil {
		g.Reasons = append(g.Reasons, "canary UNKNOWN: "+canary.Reason)
		return g
	}
	g.Known = true
	streak := *canary.ConsecutiveZeroCancelled
	g.Streak = &streak
	ts := terminalStreak
	g.TerminalStreak = &ts
	if canary.SpawnCancelledCount != nil && canary.MatureCount != nil && *canary.MatureCount > 0 {
		rate := float64(*canary.SpawnCancelledCount) / float64(*canary.MatureCount)
		g.CancelledRate = &rate
	}
	switch {
	case canary.Partial:
		g.Reasons = append(g.Reasons, "canary partial: "+canary.PartialReason)
	case canary.WindowShort:
		g.Reasons = append(g.Reasons, fmt.Sprintf("canary window short streak=%d<%d", streak, n))
	case streak < n:
		g.Verdict = "FAIL"
		g.Reasons = append(g.Reasons, fmt.Sprintf("canary consecutive_zero_cancelled=%d<%d", streak, n))
	case terminalStreak < n:
		g.Verdict = "FAIL"
		g.Reasons = append(g.Reasons, fmt.Sprintf("terminal zero_streak=%d<%d", terminalStreak, n))
	case succ.WithExternal > 0:
		g.Verdict = "PASS"
		g.Reasons = append(g.Reasons, fmt.Sprintf("successor ticket->external rows=%d", succ.WithExternal))
	case succ.Tickets == 0:
		g.Reasons = append(g.Reasons, "no successor tickets yet")
	default:
		g.Reasons = append(g.Reasons, fmt.Sprintf("successor tickets pending queued=%d", succ.Queued))
	}
	return g
}

// terminalZeroStreak: newest terminal sessions first (settled/activity),
// count trailing non-spawn-cancelled.
func terminalZeroStreak(rows []ReconcileRow, n int) int {
	term := make([]ReconcileRow, 0, len(rows))
	for _, r := range rows {
		switch CanonicalState(r.State) {
		case StateSettled, StateMerged, StateDeployed, StateAbandoned, StateBlocked:
			term = append(term, r)
		}
	}
	sort.Slice(term, func(i, j int) bool {
		ti, tj := term[i].SettledAt, term[j].SettledAt
		if ti == 0 {
			ti = term[i].LastActivityAt
		}
		if tj == 0 {
			tj = term[j].LastActivityAt
		}
		if ti != tj {
			return ti > tj
		}
		return term[i].LaneID > term[j].LaneID
	})
	if len(term) > n && n > 0 {
		term = term[:n]
	}
	streak := 0
	for _, r := range term {
		if r.Class == "spawn_no_ext" {
			break
		}
		streak++
	}
	return streak
}

func (l *Ledger) successorCounts(ctx context.Context) (SuccessorCounts, error) {
	var c SuccessorCounts
	err := l.store.SQL().QueryRowContext(ctx, `SELECT COUNT(*),
		COALESCE(SUM(CASE WHEN state='queued' THEN 1 ELSE 0 END),0),
		COALESCE(SUM(CASE WHEN state<>'queued' AND EXISTS (
			SELECT 1 FROM lanes l WHERE l.lane_id=lane_queue.lane_id
			AND l.external_id IS NOT NULL AND l.external_id<>'') THEN 1 ELSE 0 END),0)
		FROM lane_queue`).Scan(&c.Tickets, &c.Queued, &c.WithExternal)
	return c, err
}

func spawnGuardDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_GUARD"))) {
	case "off", "0", "false", "no":
		return true
	}
	return false
}

type spawnGuardLabels struct {
	Verdict string   `json:"verdict"`
	Reasons []string `json:"reasons,omitempty"`
	WindowN int      `json:"window_n"`
}

func (l *Ledger) WriteSpawnGuard(ctx context.Context, g SpawnGuard) error {
	if g.GeneratedAtMS <= 0 {
		return fmt.Errorf("%w: spawn guard needs generated_at_ms", ErrInvalid)
	}
	if g.Known && (g.Streak == nil || g.TerminalStreak == nil) {
		return fmt.Errorf("%w: spawn guard known but streak nil (UNKNOWN)", ErrInvalid)
	}
	labels, err := json.Marshal(spawnGuardLabels{Verdict: g.Verdict, Reasons: g.Reasons, WindowN: g.WindowN})
	if err != nil || len(labels) > 1024 {
		return fmt.Errorf("%w: spawn guard labels", ErrInvalid)
	}
	type dim struct {
		metric string
		value  float64
		unit   string
	}
	dims := []dim{{"spawn_guard.known", boolFloat(g.Known), "bool"}}
	if g.Known {
		dims = append(dims,
			dim{"spawn_guard.verdict_pass", boolFloat(g.Verdict == "PASS"), "bool"},
			dim{"spawn_guard.verdict_fail", boolFloat(g.Verdict == "FAIL"), "bool"},
			dim{"spawn_guard.streak", float64(*g.Streak), "sessions"},
			dim{"spawn_guard.terminal_streak", float64(*g.TerminalStreak), "sessions"},
			dim{"spawn_guard.successor_tickets", float64(g.Successor.Tickets), "tickets"},
			dim{"spawn_guard.successor_queued", float64(g.Successor.Queued), "tickets"},
			dim{"spawn_guard.successor_with_external", float64(g.Successor.WithExternal), "tickets"},
		)
		if g.CancelledRate != nil {
			dims = append(dims, dim{"spawn_guard.cancelled_rate", *g.CancelledRate, "ratio"})
		}
	}
	return l.store.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM metrics_samples WHERE source=? AND subject=?`,
			SpawnGuardSource, spawnCanarySubject); err != nil {
			return err
		}
		ins, err := tx.PrepareContext(ctx, `INSERT INTO metrics_samples
			(observed_at,source,subject,metric,value,unit,labels_json) VALUES(?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer ins.Close()
		for _, d := range dims {
			if _, err := ins.ExecContext(ctx, g.GeneratedAtMS, SpawnGuardSource,
				spawnCanarySubject, d.metric, d.value, d.unit, string(labels)); err != nil {
				return err
			}
		}
		return nil
	})
}

func (l *Ledger) LatestSpawnGuard(ctx context.Context) (SpawnGuard, error) {
	rows, err := l.store.SQL().QueryContext(ctx,
		`SELECT observed_at,metric,value,labels_json FROM metrics_samples
		 WHERE source=? AND subject=? ORDER BY observed_at, sample_id`,
		SpawnGuardSource, spawnCanarySubject)
	if err != nil {
		return SpawnGuard{}, err
	}
	defer rows.Close()
	vals := map[string]float64{}
	var at int64
	var lab string
	for rows.Next() {
		var metric, lraw string
		var v float64
		var oat int64
		if err := rows.Scan(&oat, &metric, &v, &lraw); err != nil {
			return SpawnGuard{}, err
		}
		if oat != at {
			vals, at = map[string]float64{}, oat
		}
		vals[metric], lab = v, lraw
	}
	if err := rows.Err(); err != nil {
		return SpawnGuard{}, err
	}
	g := SpawnGuard{Verdict: "UNKNOWN", WindowN: DefaultSpawnCanaryWindow}
	if len(vals) == 0 {
		g.Reasons = []string{"no spawn guard row yet"}
		return g, nil
	}
	var labels spawnGuardLabels
	_ = json.Unmarshal([]byte(lab), &labels)
	g.Verdict, g.Reasons, g.WindowN, g.GeneratedAtMS = labels.Verdict, labels.Reasons, labels.WindowN, at
	g.Known = vals["spawn_guard.known"] == 1
	if g.Known {
		streak := int(vals["spawn_guard.streak"])
		ts := int(vals["spawn_guard.terminal_streak"])
		g.Streak, g.TerminalStreak = &streak, &ts
		if v, ok := vals["spawn_guard.cancelled_rate"]; ok {
			g.CancelledRate = &v
		}
		g.Successor = SuccessorCounts{
			Tickets:      int(vals["spawn_guard.successor_tickets"]),
			Queued:       int(vals["spawn_guard.successor_queued"]),
			WithExternal: int(vals["spawn_guard.successor_with_external"]),
		}
	}
	return g, nil
}
