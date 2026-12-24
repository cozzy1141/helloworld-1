package lanelledger

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"sort"
	"strings"
)

// Spawn canary probe: every reconciler tick counts spawn health over the
// most recent N sessions (external rate, prompt-only rate, trailing
// cancelled / zero-cancelled streaks, window bounds) and persists the
// current-state row set into the existing generic metrics_samples table
// (same shape as relay-wire / context-meter samples; no new table, no
// migration). Keeper / main session read LatestSpawnCanary instead of
// hand-counting transcripts.
//
// Missing data is UNKNOWN, never 0: an empty or unorderable window yields
// Known=false with nil count pointers, and the persisted row carries only
// the explicit spawn_canary.known=0 marker plus the reason, so a reader
// can tell "probe ran, no data" from a stale healthy row and from a
// genuinely observed zero (which is stored as a real 0 dimension).

const (
	// SpawnCanarySource is the metrics_samples source for probe rows.
	SpawnCanarySource  = "spawn-canary"
	spawnCanarySubject = "fleet"
	// DefaultSpawnCanaryWindow is the recent-session window size. It is a
	// reporting window, not a capacity cap; callers may widen it.
	DefaultSpawnCanaryWindow = 20
)

// SpawnCanarySample is one session's spawn outcome, derived from the
// reconciled row (class + external id + prompt-only evidence).
type SpawnCanarySample struct {
	LaneID         string
	StartedAtMS    int64
	HasExternal    bool
	PromptOnly     bool // cancelled with transcript but no agent output
	SpawnCancelled bool // class spawn_no_ext (no-ext or prompt-only cancelled)
	// PromptOnlyChecked marks that the prompt-only determination was
	// actually made. Unchecked sessions are UNKNOWN for prompt-only
	// and never enter its denominator.
	PromptOnlyChecked bool
	// Pending marks an immature session: no external yet, non-terminal,
	// younger than DefaultSpawnAfter. External may still arrive, so it
	// is excluded from the external-rate denominator and counted apart.
	Pending bool
	// PendingExcluded marks an immature queued/dispatching session
	// whose spawn outcome is not yet decidable; excluded from the
	// external-rate denominator like Pending.
	PendingExcluded bool
}

// SpawnCanaryProbe is one probe result. Count/rate/window fields are
// pointers: nil means UNKNOWN. Known=false always carries a Reason and
// nil counts.
type SpawnCanaryProbe struct {
	Known         bool   `json:"known"`
	Reason        string `json:"reason,omitempty"`
	GeneratedAtMS int64  `json:"generated_at_ms"`
	WindowN       int    `json:"window_n"`

	WindowSessions  *int     `json:"window_sessions,omitempty"`
	WindowStartMS   *int64   `json:"window_start_ms,omitempty"`
	WindowEndMS     *int64   `json:"window_end_ms,omitempty"`
	ExternalCount   *int     `json:"external_count,omitempty"`
	ExternalRate    *float64 `json:"external_rate,omitempty"`
	PromptOnlyCount *int     `json:"prompt_only_count,omitempty"`
	// PromptOnlyRate is over checked sessions only; nil (UNKNOWN)
	// when no session in the window was checked.
	PromptOnlyRate            *float64 `json:"prompt_only_rate,omitempty"`
	PromptOnlyCheckedCount    *int     `json:"prompt_only_checked_count,omitempty"`
	PromptOnlyUnknownCount    *int     `json:"prompt_only_unknown_count,omitempty"`
	SpawnCancelledCount       *int     `json:"spawn_cancelled_count,omitempty"`
	ConsecutiveSpawnCancelled *int     `json:"consecutive_spawn_cancelled,omitempty"`
	ConsecutiveZeroCancelled  *int     `json:"consecutive_zero_cancelled,omitempty"`
	ExcludedNoStart           int      `json:"excluded_no_start,omitempty"`
	PendingCount              *int     `json:"pending_count,omitempty"`
	PendingExcludedCount      *int     `json:"pending_excluded_count,omitempty"`
	MatureCount               *int     `json:"mature_count,omitempty"`
	// Partial: an input source was unavailable or truncated, so the
	// counts may miss sessions. Counts are kept but must not be read
	// as a complete-window verdict.
	Partial       bool   `json:"partial,omitempty"`
	PartialReason string `json:"partial_reason,omitempty"`
	// WindowShort: fewer orderable sessions than windowN; rates are
	// over the smaller denominator and must not be read as full-window.
	WindowShort bool `json:"window_short,omitempty"`
}

// MarkPartial flags the probe as computed over incomplete inputs.
func (p *SpawnCanaryProbe) MarkPartial(reason string) {
	p.Partial = true
	if p.PartialReason == "" {
		p.PartialReason = reason
	} else if !strings.Contains(p.PartialReason, reason) {
		p.PartialReason += "; " + reason
	}
}

// ComputeSpawnCanary is the pure counting function over session samples.
// The window is the most recent windowN sessions by start time (ties by
// lane id, deterministic). Samples without a start time cannot be ordered
// and are excluded (counted in ExcludedNoStart); if nothing orderable
// remains the probe is UNKNOWN.
func ComputeSpawnCanary(samples []SpawnCanarySample, windowN int, generatedAtMS int64) SpawnCanaryProbe {
	if windowN <= 0 {
		windowN = DefaultSpawnCanaryWindow
	}
	p := SpawnCanaryProbe{GeneratedAtMS: generatedAtMS, WindowN: windowN}
	ordered := make([]SpawnCanarySample, 0, len(samples))
	for _, s := range samples {
		if s.StartedAtMS <= 0 {
			p.ExcludedNoStart++
			continue
		}
		ordered = append(ordered, s)
	}
	if len(ordered) == 0 {
		p.Reason = "no orderable sessions in window (empty or missing start times)"
		return p
	}
	sort.Slice(ordered, func(i, j int) bool {
		if ordered[i].StartedAtMS != ordered[j].StartedAtMS {
			return ordered[i].StartedAtMS < ordered[j].StartedAtMS
		}
		return ordered[i].LaneID < ordered[j].LaneID
	})
	if len(ordered) > windowN {
		ordered = ordered[len(ordered)-windowN:]
	}
	n := len(ordered)
	external, promptOnly, cancelled, pending, checked := 0, 0, 0, 0, 0
	for _, s := range ordered {
		if s.Pending || s.PendingExcluded {
			pending++
			// Immature sessions enter no numerator either: the
			// external rate is mature-external / mature.
			if s.PromptOnlyChecked {
				checked++
			}
			continue
		}
		if s.HasExternal {
			external++
		}
		if s.PromptOnlyChecked {
			checked++
			if s.PromptOnly {
				promptOnly++
			}
		}
		if s.SpawnCancelled {
			cancelled++
		}
	}
	unknown := n - checked
	// Trailing streaks from the newest session backwards.
	zeroStreak, cancelledStreak := 0, 0
	for i := n - 1; i >= 0 && !ordered[i].SpawnCancelled; i-- {
		zeroStreak++
	}
	for i := n - 1; i >= 0 && ordered[i].SpawnCancelled; i-- {
		cancelledStreak++
	}
	mature := n - pending
	if mature == 0 {
		p.Reason = "no mature sessions in window (all pending; external may still arrive)"
		return p
	}
	start, end := ordered[0].StartedAtMS, ordered[n-1].StartedAtMS
	extRate := float64(external) / float64(mature)
	p.Known = true
	p.WindowSessions = &n
	p.WindowStartMS = &start
	p.WindowEndMS = &end
	p.ExternalCount = &external
	p.ExternalRate = &extRate
	p.PromptOnlyCount = &promptOnly
	if checked > 0 {
		poRate := float64(promptOnly) / float64(checked)
		p.PromptOnlyRate = &poRate
	}
	p.PromptOnlyCheckedCount = &checked
	p.PromptOnlyUnknownCount = &unknown
	p.SpawnCancelledCount = &cancelled
	p.ConsecutiveSpawnCancelled = &cancelledStreak
	p.ConsecutiveZeroCancelled = &zeroStreak
	p.PendingCount = &pending
	p.PendingExcludedCount = &pending
	p.MatureCount = &mature
	p.WindowShort = n < windowN
	return p
}

// spawnCanarySamplesFromRows derives probe samples from reconciled rows.
func spawnCanarySamplesFromRows(rows []ReconcileRow, nowMS int64) []SpawnCanarySample {
	out := make([]SpawnCanarySample, 0, len(rows))
	for _, r := range rows {
		hasExt := strings.TrimSpace(r.ExternalID) != ""
		terminal := false
		switch r.State {
		case StateSettled, StateMerged, StateDeployed, StateAbandoned, StateBlocked:
			terminal = true
		}
		ageMS := nowMS - r.StartedAt
		young := r.StartedAt > 0 && ageMS < DefaultSpawnAfter.Milliseconds()
		pending := !hasExt && !terminal && young
		state := CanonicalState(r.State)
		pendingExcluded := young && (state == StateQueued || state == StateDispatching)
		out = append(out, SpawnCanarySample{
			LaneID:            r.LaneID,
			StartedAtMS:       r.StartedAt,
			HasExternal:       hasExt,
			PromptOnly:        r.PromptOnly,
			PromptOnlyChecked: r.PromptOnlyChecked,
			SpawnCancelled:    r.Class == "spawn_no_ext",
			Pending:           pending,
			PendingExcluded:   pendingExcluded,
		})
	}
	return out
}

// spawnCanaryProbeDisabled is the escape hatch:
// BRIDGE_SPAWN_CANARY_PROBE=off|0|false|no stops the periodic write.
func spawnCanaryProbeDisabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_SPAWN_CANARY_PROBE"))) {
	case "off", "0", "false", "no":
		return true
	default:
		return false
	}
}

type spawnCanaryLabels struct {
	WindowN       int    `json:"window_n"`
	WindowStartMS int64  `json:"window_start_ms,omitempty"`
	WindowEndMS   int64  `json:"window_end_ms,omitempty"`
	Reason        string `json:"reason,omitempty"`
	PartialReason string `json:"partial_reason,omitempty"`
}

func (p SpawnCanaryProbe) labels() spawnCanaryLabels {
	l := spawnCanaryLabels{WindowN: p.WindowN}
	if p.Known {
		if p.WindowStartMS != nil {
			l.WindowStartMS = *p.WindowStartMS
		}
		if p.WindowEndMS != nil {
			l.WindowEndMS = *p.WindowEndMS
		}
	} else {
		l.Reason = truncate(p.Reason, 200)
	}
	if p.Partial {
		l.PartialReason = truncate(p.PartialReason, 200)
	}
	return l
}

// WriteSpawnCanary persists the probe as a bounded current-state row set:
// prior spawn-canary rows are replaced in one transaction, so storage
// stays at one dimension set regardless of tick count. An UNKNOWN probe
// writes only the known=0 marker (no fabricated zero dimensions).
// validateSpawnCanary enforces the writer invariant: a Known probe must
// carry every required count (nil = UNKNOWN must never be persisted as a
// fabricated zero), counts must reconcile, and the prompt-only rate is
// present exactly when checked > 0.
func validateSpawnCanary(p SpawnCanaryProbe) error {
	if !p.Known {
		return nil
	}
	required := map[string]*int{
		"window_sessions": p.WindowSessions, "external_count": p.ExternalCount,
		"prompt_only_count":           p.PromptOnlyCount,
		"prompt_only_checked_count":   p.PromptOnlyCheckedCount,
		"prompt_only_unknown_count":   p.PromptOnlyUnknownCount,
		"spawn_cancelled_count":       p.SpawnCancelledCount,
		"consecutive_spawn_cancelled": p.ConsecutiveSpawnCancelled,
		"consecutive_zero_cancelled":  p.ConsecutiveZeroCancelled,
		"pending_count":               p.PendingCount, "pending_excluded_count": p.PendingExcludedCount,
		"mature_count": p.MatureCount,
	}
	for name, v := range required {
		if v == nil {
			return fmt.Errorf("%w: spawn canary known but %s is nil (UNKNOWN)", ErrInvalid, name)
		}
		if *v < 0 {
			return fmt.Errorf("%w: spawn canary %s negative", ErrInvalid, name)
		}
	}
	if p.WindowStartMS == nil || p.WindowEndMS == nil || p.ExternalRate == nil {
		return fmt.Errorf("%w: spawn canary known but window/external_rate is nil (UNKNOWN)", ErrInvalid)
	}
	n := *p.WindowSessions
	if n <= 0 || *p.MatureCount <= 0 || *p.MatureCount+*p.PendingExcludedCount != n ||
		*p.PromptOnlyCheckedCount+*p.PromptOnlyUnknownCount != n ||
		*p.PromptOnlyCount > *p.PromptOnlyCheckedCount ||
		*p.ExternalCount > n || *p.SpawnCancelledCount > n {
		return fmt.Errorf("%w: spawn canary counts do not reconcile", ErrInvalid)
	}
	if *p.ExternalRate < 0 || *p.ExternalRate > 1 ||
		math.Abs(*p.ExternalRate-float64(*p.ExternalCount)/float64(*p.MatureCount)) > 1e-9 {
		return fmt.Errorf("%w: spawn canary external_rate does not reconcile", ErrInvalid)
	}
	if *p.PromptOnlyCheckedCount == 0 {
		if p.PromptOnlyRate != nil {
			return fmt.Errorf("%w: spawn canary prompt_only_rate present with zero checked", ErrInvalid)
		}
	} else if p.PromptOnlyRate == nil || *p.PromptOnlyRate < 0 || *p.PromptOnlyRate > 1 ||
		math.Abs(*p.PromptOnlyRate-float64(*p.PromptOnlyCount)/float64(*p.PromptOnlyCheckedCount)) > 1e-9 {
		return fmt.Errorf("%w: spawn canary prompt_only_rate nil/invalid with checked>0", ErrInvalid)
	}
	return nil
}

func (l *Ledger) WriteSpawnCanary(ctx context.Context, p SpawnCanaryProbe) error {
	if p.GeneratedAtMS <= 0 {
		return fmt.Errorf("%w: spawn canary needs generated_at_ms", ErrInvalid)
	}
	if err := validateSpawnCanary(p); err != nil {
		return err
	}
	labels, err := json.Marshal(p.labels())
	if err != nil || len(labels) > 1024 {
		return fmt.Errorf("%w: spawn canary labels", ErrInvalid)
	}
	type dim struct {
		metric string
		value  float64
		unit   string
	}
	dims := []dim{{"spawn_canary.known", boolFloat(p.Known), "bool"}}
	if p.Known {
		dims = append(dims,
			dim{"spawn_canary.window_sessions", float64(derefInt(p.WindowSessions)), "sessions"},
			dim{"spawn_canary.external_count", float64(derefInt(p.ExternalCount)), "sessions"},
			dim{"spawn_canary.external_rate", derefFloat(p.ExternalRate), "ratio"},
			dim{"spawn_canary.prompt_only_count", float64(derefInt(p.PromptOnlyCount)), "sessions"},
			dim{"spawn_canary.prompt_only_checked_count", float64(derefInt(p.PromptOnlyCheckedCount)), "sessions"},
			dim{"spawn_canary.prompt_only_unknown_count", float64(derefInt(p.PromptOnlyUnknownCount)), "sessions"},
			dim{"spawn_canary.spawn_cancelled_count", float64(derefInt(p.SpawnCancelledCount)), "sessions"},
			dim{"spawn_canary.consecutive_spawn_cancelled", float64(derefInt(p.ConsecutiveSpawnCancelled)), "sessions"},
			dim{"spawn_canary.consecutive_zero_cancelled", float64(derefInt(p.ConsecutiveZeroCancelled)), "sessions"},
			dim{"spawn_canary.excluded_no_start", float64(p.ExcludedNoStart), "sessions"},
			dim{"spawn_canary.pending_count", float64(derefInt(p.PendingCount)), "sessions"},
			dim{"spawn_canary.pending_excluded_count", float64(derefInt(p.PendingExcludedCount)), "sessions"},
			dim{"spawn_canary.mature_count", float64(derefInt(p.MatureCount)), "sessions"},
			dim{"spawn_canary.window_short", boolFloat(p.WindowShort), "bool"},
			dim{"spawn_canary.partial", boolFloat(p.Partial), "bool"},
		)
		if p.PromptOnlyRate != nil {
			dims = append(dims, dim{"spawn_canary.prompt_only_rate", *p.PromptOnlyRate, "ratio"})
		}
	}
	return l.store.WithTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM metrics_samples WHERE source=? AND subject=?`,
			SpawnCanarySource, spawnCanarySubject); err != nil {
			return err
		}
		ins, err := tx.PrepareContext(ctx, `INSERT INTO metrics_samples
			(observed_at,source,subject,metric,value,unit,labels_json) VALUES(?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer ins.Close()
		for _, d := range dims {
			if _, err := ins.ExecContext(ctx, p.GeneratedAtMS, SpawnCanarySource,
				spawnCanarySubject, d.metric, d.value, d.unit, string(labels)); err != nil {
				return err
			}
		}
		return nil
	})
}

// LatestSpawnCanary reads the persisted probe back. No row, an explicit
// unknown marker, or an inconsistent dimension set all read UNKNOWN with
// a reason and nil counts — never zeros.
func (l *Ledger) LatestSpawnCanary(ctx context.Context) (SpawnCanaryProbe, error) {
	rows, err := l.store.SQL().QueryContext(ctx,
		`SELECT observed_at,metric,value,labels_json FROM metrics_samples
		 WHERE source=? AND subject=? ORDER BY observed_at, sample_id`,
		SpawnCanarySource, spawnCanarySubject)
	if err != nil {
		return SpawnCanaryProbe{}, err
	}
	defer rows.Close()
	vals := map[string]float64{}
	var observedAt int64
	var labelsRaw string
	for rows.Next() {
		var metric, lab string
		var value float64
		var at int64
		if err := rows.Scan(&at, &metric, &value, &lab); err != nil {
			return SpawnCanaryProbe{}, err
		}
		if at != observedAt { // keep only the newest tick's dimension set
			vals = map[string]float64{}
			observedAt = at
		}
		vals[metric] = value
		labelsRaw = lab
	}
	if err := rows.Err(); err != nil {
		return SpawnCanaryProbe{}, err
	}
	if len(vals) == 0 {
		return SpawnCanaryProbe{
			Reason:  "no spawn canary probe row yet (reconciler has not written one)",
			WindowN: DefaultSpawnCanaryWindow,
		}, nil
	}
	var lab spawnCanaryLabels
	_ = json.Unmarshal([]byte(labelsRaw), &lab)
	p := SpawnCanaryProbe{GeneratedAtMS: observedAt, WindowN: lab.WindowN}
	if p.WindowN <= 0 {
		p.WindowN = DefaultSpawnCanaryWindow
	}
	known, hasKnown := vals["spawn_canary.known"]
	if !hasKnown || known == 0 {
		p.Reason = firstNonEmpty(lab.Reason, "probe reported UNKNOWN")
		return p, nil
	}
	intDim := func(metric string) (*int, bool) {
		v, ok := vals[metric]
		if !ok || v < 0 || v != math.Trunc(v) {
			return nil, false
		}
		n := int(v)
		return &n, true
	}
	rateDim := func(metric string) (*float64, bool) {
		v, ok := vals[metric]
		if !ok || v < 0 || v > 1 {
			return nil, false
		}
		return &v, true
	}
	var ok bool
	if p.WindowSessions, ok = intDim("spawn_canary.window_sessions"); !ok {
		return unknownProbe(p, "inconsistent probe rows: window_sessions missing/invalid"), nil
	}
	if p.ExternalCount, ok = intDim("spawn_canary.external_count"); !ok {
		return unknownProbe(p, "inconsistent probe rows: external_count missing/invalid"), nil
	}
	if p.ExternalRate, ok = rateDim("spawn_canary.external_rate"); !ok {
		return unknownProbe(p, "inconsistent probe rows: external_rate missing/invalid"), nil
	}
	if p.PromptOnlyCount, ok = intDim("spawn_canary.prompt_only_count"); !ok {
		return unknownProbe(p, "inconsistent probe rows: prompt_only_count missing/invalid"), nil
	}
	if p.PromptOnlyCheckedCount, ok = intDim("spawn_canary.prompt_only_checked_count"); !ok {
		return unknownProbe(p, "inconsistent probe rows: prompt_only_checked_count missing/invalid (pre-wiring row)"), nil
	}
	if p.PromptOnlyUnknownCount, ok = intDim("spawn_canary.prompt_only_unknown_count"); !ok {
		return unknownProbe(p, "inconsistent probe rows: prompt_only_unknown_count missing/invalid (pre-wiring row)"), nil
	}
	if *p.PromptOnlyCheckedCount > 0 {
		if p.PromptOnlyRate, ok = rateDim("spawn_canary.prompt_only_rate"); !ok {
			return unknownProbe(p, "inconsistent probe rows: prompt_only_rate missing/invalid"), nil
		}
	}
	if p.SpawnCancelledCount, ok = intDim("spawn_canary.spawn_cancelled_count"); !ok {
		return unknownProbe(p, "inconsistent probe rows: spawn_cancelled_count missing/invalid"), nil
	}
	if p.ConsecutiveSpawnCancelled, ok = intDim("spawn_canary.consecutive_spawn_cancelled"); !ok {
		return unknownProbe(p, "inconsistent probe rows: consecutive_spawn_cancelled missing/invalid"), nil
	}
	if p.ConsecutiveZeroCancelled, ok = intDim("spawn_canary.consecutive_zero_cancelled"); !ok {
		return unknownProbe(p, "inconsistent probe rows: consecutive_zero_cancelled missing/invalid"), nil
	}
	if v, ok := intDim("spawn_canary.excluded_no_start"); ok {
		p.ExcludedNoStart = *v
	}
	if p.PendingCount, ok = intDim("spawn_canary.pending_count"); !ok {
		return unknownProbe(p, "inconsistent probe rows: pending_count missing/invalid (pre-maturity row)"), nil
	}
	if p.PendingExcludedCount, ok = intDim("spawn_canary.pending_excluded_count"); !ok {
		return unknownProbe(p, "inconsistent probe rows: pending_excluded_count missing/invalid (pre-wiring row)"), nil
	}
	if p.MatureCount, ok = intDim("spawn_canary.mature_count"); !ok {
		return unknownProbe(p, "inconsistent probe rows: mature_count missing/invalid (pre-maturity row)"), nil
	}
	if v, ok := vals["spawn_canary.partial"]; ok && v != 0 {
		p.Partial = true
		p.PartialReason = lab.PartialReason
	}
	if v, ok := vals["spawn_canary.window_short"]; ok {
		p.WindowShort = v != 0
	}
	// Reconciliation: dimensions must agree with each other, otherwise the
	// row set is not trustworthy and reads UNKNOWN.
	n := *p.WindowSessions
	poRateOK := (*p.PromptOnlyCheckedCount == 0 && p.PromptOnlyRate == nil) ||
		(*p.PromptOnlyCheckedCount > 0 && p.PromptOnlyRate != nil &&
			math.Abs(*p.PromptOnlyRate-float64(*p.PromptOnlyCount)/float64(*p.PromptOnlyCheckedCount)) <= 1e-9)
	if n <= 0 || *p.ExternalCount > n || *p.PromptOnlyCount > *p.PromptOnlyCheckedCount ||
		*p.PromptOnlyCheckedCount+*p.PromptOnlyUnknownCount != n ||
		*p.SpawnCancelledCount > n || *p.ConsecutiveSpawnCancelled > n ||
		*p.ConsecutiveZeroCancelled > n ||
		*p.MatureCount <= 0 || *p.MatureCount+*p.PendingExcludedCount != n ||
		math.Abs(*p.ExternalRate-float64(*p.ExternalCount)/float64(*p.MatureCount)) > 1e-9 ||
		!poRateOK ||
		lab.WindowStartMS <= 0 || lab.WindowEndMS < lab.WindowStartMS {
		return unknownProbe(p, "inconsistent probe rows: dimensions do not reconcile"), nil
	}
	start, end := lab.WindowStartMS, lab.WindowEndMS
	p.WindowStartMS, p.WindowEndMS = &start, &end
	p.Known = true
	return p, nil
}

func unknownProbe(p SpawnCanaryProbe, reason string) SpawnCanaryProbe {
	return SpawnCanaryProbe{
		Reason: reason, GeneratedAtMS: p.GeneratedAtMS, WindowN: p.WindowN,
	}
}

func boolFloat(b bool) float64 {
	if b {
		return 1
	}
	return 0
}

func derefInt(p *int) int {
	if p == nil {
		return 0
	}
	return *p
}

func derefFloat(p *float64) float64 {
	if p == nil {
		return 0
	}
	return *p
}
