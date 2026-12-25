package lanelledger

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Streak epoch injection (§1.1): the deploy/enable claim injects the
// streak start point via owner flag (option) or env; unset/invalid is
// UNKNOWN (epoch 0), never guessed. Verdict rows persist to
// metrics_samples source=spawn-streak, bounded like spawn-guard.

const SpawnStreakSource = "spawn-streak"

// ResolveStreakEpoch: option > BRIDGE_SPAWN_STREAK_EPOCH_MS >
// BRIDGE_SPAWN_STREAK_EPOCH (RFC3339). Returns (0, reason) when unset
// or invalid so the judge reports UNKNOWN.
func ResolveStreakEpoch(optionMS int64) (int64, string) {
	if optionMS > 0 {
		return optionMS, "option"
	}
	if raw := strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_STREAK_EPOCH_MS")); raw != "" {
		ms, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || ms <= 0 {
			return 0, "env_ms_invalid"
		}
		return ms, "env_ms"
	}
	if raw := strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_STREAK_EPOCH")); raw != "" {
		t, err := time.Parse(time.RFC3339, raw)
		if err != nil {
			return 0, "env_rfc3339_invalid"
		}
		return t.UnixMilli(), "env_rfc3339"
	}
	return 0, "unset"
}

func spawnStreakDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_STREAK"))) {
	case "off", "0", "false", "no":
		return true
	}
	return false
}

type spawnStreakLabels struct {
	Verdict     string `json:"verdict"`
	Reason      string `json:"reason,omitempty"`
	Target      int    `json:"target"`
	EpochSource string `json:"epoch_source,omitempty"`
	ResetLaneID string `json:"reset_lane_id,omitempty"`
}

func (l *Ledger) WriteSpawnStreak(ctx context.Context, v StreakVerdict) error {
	if v.GeneratedAtMS <= 0 {
		return fmt.Errorf("%w: spawn streak needs generated_at_ms", ErrInvalid)
	}
	if v.Known && v.Streak == nil {
		return fmt.Errorf("%w: spawn streak known but streak nil (UNKNOWN)", ErrInvalid)
	}
	labels, err := json.Marshal(spawnStreakLabels{Verdict: v.Verdict, Reason: v.Reason,
		Target: v.Target, EpochSource: v.EpochSource, ResetLaneID: v.ResetLaneID})
	if err != nil || len(labels) > 1024 {
		return fmt.Errorf("%w: spawn streak labels", ErrInvalid)
	}
	type dim struct {
		metric string
		value  float64
		unit   string
	}
	dims := []dim{{"spawn_streak.known", boolFloat(v.Known), "bool"}}
	if v.Known {
		dims = append(dims,
			dim{"spawn_streak.verdict_pass", boolFloat(v.Verdict == "PASS"), "bool"},
			dim{"spawn_streak.verdict_fail", boolFloat(v.Verdict == "FAIL"), "bool"},
			dim{"spawn_streak.streak", float64(*v.Streak), "sessions"},
			dim{"spawn_streak.epoch_ms", float64(v.EpochMS), "ms"},
			dim{"spawn_streak.mature_post_epoch", float64(v.MaturePostEpoch), "sessions"},
			dim{"spawn_streak.excluded_pre_epoch", float64(v.ExcludedPreEpoch), "sessions"},
			dim{"spawn_streak.pending_barrier", float64(v.PendingBarrier), "sessions"},
		)
	}
	return l.store.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `DELETE FROM metrics_samples WHERE source=? AND subject=?`,
			SpawnStreakSource, spawnCanarySubject); err != nil {
			return err
		}
		ins, err := tx.PrepareContext(ctx, `INSERT INTO metrics_samples
			(observed_at,source,subject,metric,value,unit,labels_json) VALUES(?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer ins.Close()
		for _, d := range dims {
			if _, err := ins.ExecContext(ctx, v.GeneratedAtMS, SpawnStreakSource,
				spawnCanarySubject, d.metric, d.value, d.unit, string(labels)); err != nil {
				return err
			}
		}
		return nil
	})
}

func (l *Ledger) LatestSpawnStreak(ctx context.Context) (StreakVerdict, error) {
	rows, err := l.store.SQL().QueryContext(ctx,
		`SELECT observed_at,metric,value,labels_json FROM metrics_samples
		 WHERE source=? AND subject=? ORDER BY observed_at, sample_id`,
		SpawnStreakSource, spawnCanarySubject)
	if err != nil {
		return StreakVerdict{}, err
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
			return StreakVerdict{}, err
		}
		if oat != at {
			vals, at = map[string]float64{}, oat
		}
		vals[metric], lab = v, lraw
	}
	if err := rows.Err(); err != nil {
		return StreakVerdict{}, err
	}
	v := StreakVerdict{Verdict: "UNKNOWN", Target: DefaultSpawnCanaryWindow}
	if len(vals) == 0 {
		v.Reason = "no spawn streak row yet"
		return v, nil
	}
	var labels spawnStreakLabels
	_ = json.Unmarshal([]byte(lab), &labels)
	v.Verdict, v.Reason, v.Target = labels.Verdict, labels.Reason, labels.Target
	v.EpochSource, v.ResetLaneID, v.GeneratedAtMS = labels.EpochSource, labels.ResetLaneID, at
	v.Known = vals["spawn_streak.known"] == 1
	if v.Known {
		streak := int(vals["spawn_streak.streak"])
		v.Streak = &streak
		v.EpochMS = int64(vals["spawn_streak.epoch_ms"])
		v.MaturePostEpoch = int(vals["spawn_streak.mature_post_epoch"])
		v.ExcludedPreEpoch = int(vals["spawn_streak.excluded_pre_epoch"])
		v.PendingBarrier = int(vals["spawn_streak.pending_barrier"])
	}
	return v, nil
}
