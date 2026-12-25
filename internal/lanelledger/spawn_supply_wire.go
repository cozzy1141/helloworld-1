package lanelledger

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// Supply probe wiring (§1.1): owner tick injects agents/frames
// (option > env BRIDGE_SPAWN_SUPPLY_AGENTS/FRAMES); unset is UNKNOWN
// known=0, never PASS/0%. Snapshot history persists bounded
// (source=spawn-supply-snap, last 64 ticks); verdict rows replace
// bounded (source=spawn-supply) like spawn-guard/streak.

const (
	SpawnSupplySource     = "spawn-supply"
	spawnSupplySnapSource = "spawn-supply-snap"
	spawnSupplySnapKeep   = 64
)

func spawnSupplyDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_SUPPLY"))) {
	case "off", "0", "false", "no":
		return true
	}
	return false
}

func resolveSupplyInput(agents, frames *int) (int, int, bool) {
	get := func(p *int, env string) (int, bool) {
		if p != nil {
			return *p, *p >= 0
		}
		raw := strings.TrimSpace(os.Getenv(env))
		if raw == "" {
			return 0, false
		}
		n, err := strconv.Atoi(raw)
		return n, err == nil && n >= 0
	}
	a, aok := get(agents, "BRIDGE_SPAWN_SUPPLY_AGENTS")
	f, fok := get(frames, "BRIDGE_SPAWN_SUPPLY_FRAMES")
	return a, f, aok && fok
}

// MaterializeSpawnSupply appends this tick's snapshot (when known),
// judges sustained recovery over history, persists the verdict.
func (l *Ledger) MaterializeSpawnSupply(ctx context.Context, agents, frames *int, nowMS int64) (SupplyVerdict, error) {
	if nowMS <= 0 {
		return SupplyVerdict{}, fmt.Errorf("%w: spawn supply needs now_ms", ErrInvalid)
	}
	a, f, known := resolveSupplyInput(agents, frames)
	if known {
		if err := l.appendSupplySnapshot(ctx, SupplySnapshot{AtMS: nowMS, Agents: a, Frames: f, Known: true}); err != nil {
			return SupplyVerdict{}, err
		}
	}
	snaps, err := l.supplySnapshots(ctx)
	if err != nil {
		return SupplyVerdict{}, err
	}
	v := JudgeSupplyRecovery(snaps, DefaultSupplySustainSeconds)
	v.Known = len(snaps) > 0
	v.GeneratedAtMS = nowMS
	if err := l.WriteSpawnSupply(ctx, v); err != nil {
		return SupplyVerdict{}, err
	}
	return v, nil
}

func (l *Ledger) appendSupplySnapshot(ctx context.Context, s SupplySnapshot) error {
	return l.store.WithTx(ctx, func(tx *sql.Tx) error {
		for _, d := range []struct {
			metric string
			value  int
		}{{"spawn_supply.agents", s.Agents}, {"spawn_supply.frames", s.Frames}} {
			if _, err := tx.ExecContext(ctx, `INSERT INTO metrics_samples
				(observed_at,source,subject,metric,value,unit,labels_json) VALUES(?,?,?,?,?,?,?)`,
				s.AtMS, spawnSupplySnapSource, spawnCanarySubject, d.metric, float64(d.value), "count", "{}"); err != nil {
				return err
			}
		}
		_, err := tx.ExecContext(ctx, `DELETE FROM metrics_samples WHERE source=? AND subject=?
			AND observed_at NOT IN (SELECT DISTINCT observed_at FROM metrics_samples
				WHERE source=? AND subject=? ORDER BY observed_at DESC LIMIT ?)`,
			spawnSupplySnapSource, spawnCanarySubject, spawnSupplySnapSource, spawnCanarySubject, spawnSupplySnapKeep)
		return err
	})
}

func (l *Ledger) supplySnapshots(ctx context.Context) ([]SupplySnapshot, error) {
	rows, err := l.store.SQL().QueryContext(ctx,
		`SELECT observed_at,metric,value FROM metrics_samples
		 WHERE source=? AND subject=? ORDER BY observed_at, sample_id`,
		spawnSupplySnapSource, spawnCanarySubject)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var snaps []SupplySnapshot
	for rows.Next() {
		var at int64
		var metric string
		var v float64
		if err := rows.Scan(&at, &metric, &v); err != nil {
			return nil, err
		}
		if len(snaps) == 0 || snaps[len(snaps)-1].AtMS != at {
			snaps = append(snaps, SupplySnapshot{AtMS: at, Known: true})
		}
		switch metric {
		case "spawn_supply.agents":
			snaps[len(snaps)-1].Agents = int(v)
		case "spawn_supply.frames":
			snaps[len(snaps)-1].Frames = int(v)
		}
	}
	return snaps, rows.Err()
}

type spawnSupplyLabels struct {
	Verdict string `json:"verdict"`
	Reason  string `json:"reason,omitempty"`
}

func (l *Ledger) WriteSpawnSupply(ctx context.Context, v SupplyVerdict) error {
	if v.GeneratedAtMS <= 0 {
		return fmt.Errorf("%w: spawn supply needs generated_at_ms", ErrInvalid)
	}
	labels, err := json.Marshal(spawnSupplyLabels{Verdict: v.Verdict, Reason: v.Reason})
	if err != nil || len(labels) > 1024 {
		return fmt.Errorf("%w: spawn supply labels", ErrInvalid)
	}
	type dim struct {
		metric string
		value  float64
		unit   string
	}
	dims := []dim{{"spawn_supply.known", boolFloat(v.Known), "bool"}}
	if v.Known {
		dims = append(dims,
			dim{"spawn_supply.verdict_pass", boolFloat(v.Verdict == "PASS"), "bool"},
			dim{"spawn_supply.verdict_fail", boolFloat(v.Verdict == "FAIL"), "bool"},
			dim{"spawn_supply.flaps", float64(v.Flaps), "count"},
			dim{"spawn_supply.sustained_seconds", float64(v.SustainedSeconds), "seconds"},
		)
	}
	return l.store.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM metrics_samples WHERE source=? AND subject=?`,
			SpawnSupplySource, spawnCanarySubject); err != nil {
			return err
		}
		for _, d := range dims {
			if _, err := tx.ExecContext(ctx, `INSERT INTO metrics_samples
				(observed_at,source,subject,metric,value,unit,labels_json) VALUES(?,?,?,?,?,?,?)`,
				v.GeneratedAtMS, SpawnSupplySource, spawnCanarySubject, d.metric, d.value, d.unit, string(labels)); err != nil {
				return err
			}
		}
		return nil
	})
}

func (l *Ledger) LatestSpawnSupply(ctx context.Context) (SupplyVerdict, error) {
	rows, err := l.store.SQL().QueryContext(ctx,
		`SELECT observed_at,metric,value,labels_json FROM metrics_samples
		 WHERE source=? AND subject=? ORDER BY observed_at, sample_id`,
		SpawnSupplySource, spawnCanarySubject)
	if err != nil {
		return SupplyVerdict{}, err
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
			return SupplyVerdict{}, err
		}
		if oat != at {
			vals, at = map[string]float64{}, oat
		}
		vals[metric], lab = v, lraw
	}
	if err := rows.Err(); err != nil {
		return SupplyVerdict{}, err
	}
	v := SupplyVerdict{Verdict: "UNKNOWN"}
	if len(vals) == 0 {
		v.Reason = "no spawn supply row yet"
		return v, nil
	}
	var labels spawnSupplyLabels
	_ = json.Unmarshal([]byte(lab), &labels)
	v.Verdict, v.Reason, v.GeneratedAtMS = labels.Verdict, labels.Reason, at
	v.Known = vals["spawn_supply.known"] == 1
	if v.Known {
		v.Flaps = int(vals["spawn_supply.flaps"])
		v.SustainedSeconds = int64(vals["spawn_supply.sustained_seconds"])
	}
	return v, nil
}
