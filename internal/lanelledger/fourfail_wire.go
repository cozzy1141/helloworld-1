package lanelledger

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/stickland1101/bridge/internal/fourfail"
)

// Four-fail wiring: owner tick judges the four failure classes plus stock
// closeout from reconciled rows and persists a bounded current-state row
// set into metrics_samples (source=four-fail). Classes with no row-level
// evidence (false_done, stream_drop) stay UNKNOWN with nil rate, never 0.
// Opt-in like MaterializeSpawnCanary: default off, reconciler-owner
// defaults on, CLI reconcile-lanes/--watch never writes. Kill switch
// BRIDGE_FOURFAIL=off.

const (
	FourFailSource  = "four-fail"
	fourFailSubject = "fleet"
	// DefaultFourFailStaleHours: stock items older than this need a
	// successor or close; younger items keep watching.
	DefaultFourFailStaleHours = 24.0
)

type FourFailReport struct {
	GeneratedAtMS int64                `json:"generated_at_ms"`
	Result        fourfail.Result      `json:"result"`
	Stock         fourfail.StockResult `json:"stock"`
}

func fourFailDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_FOURFAIL"))) {
	case "off", "0", "false":
		return true
	}
	return false
}

// ComputeFourFail derives evidence from reconciled rows. silent_length and
// spawn_no_ext are row classes (observed = all rows); false_done and
// stream_drop have no row-level source here and remain unmeasured.
func ComputeFourFail(rows []ReconcileRow, nowMS int64, staleAfterHours float64) FourFailReport {
	if staleAfterHours <= 0 {
		staleAfterHours = DefaultFourFailStaleHours
	}
	var ev fourfail.Evidence
	if len(rows) > 0 {
		obs := len(rows)
		sl, ne := 0, 0
		for _, r := range rows {
			switch r.Class {
			case "silent_length":
				sl++
			case "spawn_no_ext":
				ne++
			}
		}
		ev.SilentLength = fourfail.ClassEvidence{Observed: &obs, Failures: &sl}
		ev.SpawnNoExt = fourfail.ClassEvidence{Observed: &obs, Failures: &ne}
	}
	var items []fourfail.StockItem
	for _, r := range rows {
		var class fourfail.Class
		switch r.Class {
		case "silent_length":
			class = fourfail.SilentLength
		case "spawn_no_ext":
			class = fourfail.SpawnNoExt
		default:
			continue
		}
		it := fourfail.StockItem{ID: r.LaneID, Class: class, HasSuccessor: r.Requeued}
		if r.LastActivityAt > 0 && nowMS >= r.LastActivityAt {
			it.EvidenceKnown = true
			it.AgeHours = float64(nowMS-r.LastActivityAt) / 3600000.0
		}
		items = append(items, it)
	}
	return FourFailReport{
		GeneratedAtMS: nowMS,
		Result:        fourfail.Judge(ev),
		Stock:         fourfail.JudgeStockCloseout(items, staleAfterHours),
	}
}

type fourFailLabels struct {
	Overall      string            `json:"overall"`
	StockVerdict string            `json:"stock_verdict"`
	Classes      map[string]string `json:"classes"`
}

func (r FourFailReport) labels() fourFailLabels {
	l := fourFailLabels{
		Overall: string(r.Result.Overall), StockVerdict: string(r.Stock.Verdict),
		Classes: map[string]string{},
	}
	for c, v := range r.Result.Classes {
		l.Classes[string(c)] = string(v.Verdict) + ":" + v.Reason
	}
	return l
}

// WriteFourFail replaces the four-fail row set in one transaction.
// Unmeasured classes write no rate dimension (UNKNOWN, never 0).
func (l *Ledger) WriteFourFail(ctx context.Context, r FourFailReport) error {
	if r.GeneratedAtMS <= 0 {
		return fmt.Errorf("%w: four-fail needs generated_at_ms", ErrInvalid)
	}
	labels, err := json.Marshal(r.labels())
	if err != nil || len(labels) > 1024 {
		return fmt.Errorf("%w: four-fail labels", ErrInvalid)
	}
	type dim struct {
		metric string
		value  float64
		unit   string
	}
	dims := []dim{{"four_fail.known", 1, "bool"}}
	for _, c := range []fourfail.Class{fourfail.SilentLength, fourfail.FalseDone, fourfail.StreamDrop, fourfail.SpawnNoExt} {
		v := r.Result.Classes[c]
		if v.Observed != nil {
			dims = append(dims, dim{"four_fail." + string(c) + ".observed", float64(*v.Observed), "sessions"})
		}
		if v.Failures != nil {
			dims = append(dims, dim{"four_fail." + string(c) + ".failures", float64(*v.Failures), "sessions"})
		}
		if v.Rate != nil {
			dims = append(dims, dim{"four_fail." + string(c) + ".rate", *v.Rate, "ratio"})
		}
	}
	for _, a := range []fourfail.StockAction{fourfail.StockClose, fourfail.StockSuccessor, fourfail.StockKeep, fourfail.StockUnknown} {
		dims = append(dims, dim{"four_fail.stock." + string(a), float64(r.Stock.Counts[a]), "sessions"})
	}
	return l.store.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM metrics_samples WHERE source=? AND subject=?`,
			FourFailSource, fourFailSubject); err != nil {
			return err
		}
		ins, err := tx.PrepareContext(ctx, `INSERT INTO metrics_samples
			(observed_at,source,subject,metric,value,unit,labels_json) VALUES(?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer ins.Close()
		for _, d := range dims {
			if _, err := ins.ExecContext(ctx, r.GeneratedAtMS, FourFailSource,
				fourFailSubject, d.metric, d.value, d.unit, string(labels)); err != nil {
				return err
			}
		}
		return nil
	})
}

// LatestFourFail reads verdicts back from labels; no row = zero report
// (GeneratedAtMS 0), never a fabricated PASS.
func (l *Ledger) LatestFourFail(ctx context.Context) (FourFailReport, error) {
	rows, err := l.store.SQL().QueryContext(ctx,
		`SELECT observed_at,labels_json FROM metrics_samples
		 WHERE source=? AND subject=? ORDER BY observed_at, sample_id LIMIT 1`,
		FourFailSource, fourFailSubject)
	if err != nil {
		return FourFailReport{}, err
	}
	defer rows.Close()
	if !rows.Next() {
		return FourFailReport{}, rows.Err()
	}
	var at int64
	var raw string
	if err := rows.Scan(&at, &raw); err != nil {
		return FourFailReport{}, err
	}
	var lab fourFailLabels
	if err := json.Unmarshal([]byte(raw), &lab); err != nil {
		return FourFailReport{}, err
	}
	rep := FourFailReport{GeneratedAtMS: at}
	rep.Result.Overall = fourfail.Verdict(lab.Overall)
	rep.Result.Classes = map[fourfail.Class]fourfail.ClassVerdict{}
	for c, s := range lab.Classes {
		v, reason, _ := strings.Cut(s, ":")
		rep.Result.Classes[fourfail.Class(c)] = fourfail.ClassVerdict{Verdict: fourfail.Verdict(v), Reason: reason}
	}
	rep.Stock.Verdict = fourfail.Verdict(lab.StockVerdict)
	return rep, rows.Err()
}
