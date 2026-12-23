// Package taskrates persists the S0 task-tracking three-rate observations
// (orphan / skip-no-followup / spawn-failure) in the existing append-only
// event ledger. It deliberately does not create a second rate table and does
// not write the S1 task authority tables: the event dedupe key is the rate
// observation identity, and a replay appends zero rows.
package taskrates

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

const (
	// EventKind is the event ledger namespace for persisted rate observations.
	EventKind = "task.rate.observed"
	// DedupePrefix keeps task-rate observations out of the S1 task:<id>:...
	// event namespace.
	DedupePrefix = "task-rate:"
	// WriterName is recorded in every payload so a row has a writer identity.
	WriterName = "task-rates"

	StatusOK      = "OK"
	StatusUnknown = "UNKNOWN"

	RateOrphan          = "orphan"
	RateSkipNoFollowup  = "skip_no_followup"
	RateSpawnFailure    = "spawn_failure"
	maxObservationBytes = 16 << 10
)

// RateNames is the closed S0 rate set. A writer must emit all three in one
// batch; the reader never invents a missing rate as 0%.
var RateNames = []string{RateOrphan, RateSkipNoFollowup, RateSpawnFailure}

// IsRateName reports whether name is one of the three S0 rates.
func IsRateName(name string) bool {
	for _, n := range RateNames {
		if n == name {
			return true
		}
	}
	return false
}

// Observation is one real-row rate measurement. UNKNOWN is explicit: Rate is
// nil and UnknownReason is non-empty; it is never rendered as 0.
type Observation struct {
	RateName          string   `json:"rate_name"`
	WindowMS          int64    `json:"window_ms"`
	ObservedAtMS      int64    `json:"observed_at_ms"`
	Numerator         int64    `json:"numerator"`
	Denominator       int64    `json:"denominator"`
	Status            string   `json:"status"`
	UnknownReason     string   `json:"unknown_reason,omitempty"`
	Rate              *float64 `json:"rate"`
	SourceFingerprint string   `json:"source_fingerprint"`
}

// Validate enforces the true-row/UNKNOWN rules before anything is written.
func (o Observation) Validate() error {
	if !IsRateName(o.RateName) {
		return fmt.Errorf("unknown rate_name %q", o.RateName)
	}
	if o.WindowMS <= 0 || o.ObservedAtMS <= 0 {
		return fmt.Errorf("%s: window_ms and observed_at_ms must be > 0", o.RateName)
	}
	if o.Numerator < 0 || o.Denominator < 0 {
		return fmt.Errorf("%s: numerator/denominator must be >= 0", o.RateName)
	}
	if strings.TrimSpace(o.SourceFingerprint) == "" || len(o.SourceFingerprint) > 256 {
		return fmt.Errorf("%s: source_fingerprint must be 1..256 bytes", o.RateName)
	}
	switch o.Status {
	case StatusOK:
		if o.Denominator <= 0 {
			return fmt.Errorf("%s: OK requires a positive denominator", o.RateName)
		}
		if o.Numerator > o.Denominator {
			return fmt.Errorf("%s: numerator %d > denominator %d", o.RateName, o.Numerator, o.Denominator)
		}
		if o.Rate == nil || math.IsNaN(*o.Rate) || math.IsInf(*o.Rate, 0) {
			return fmt.Errorf("%s: OK requires a finite rate", o.RateName)
		}
		want := float64(o.Numerator) / float64(o.Denominator)
		if math.Abs(*o.Rate-want) > 1e-9 {
			return fmt.Errorf("%s: rate %v != %d/%d", o.RateName, *o.Rate, o.Numerator, o.Denominator)
		}
		if o.UnknownReason != "" {
			return fmt.Errorf("%s: OK must not carry unknown_reason", o.RateName)
		}
	case StatusUnknown:
		if o.Rate != nil {
			return fmt.Errorf("%s: UNKNOWN must not carry a rate", o.RateName)
		}
		if strings.TrimSpace(o.UnknownReason) == "" {
			return fmt.Errorf("%s: UNKNOWN requires a reason", o.RateName)
		}
	default:
		return fmt.Errorf("%s: status %q is not OK|UNKNOWN", o.RateName, o.Status)
	}
	return nil
}

func (o Observation) fingerprintToken() string {
	sum := sha256.Sum256([]byte(o.SourceFingerprint))
	return hex.EncodeToString(sum[:8])
}

// DedupeKey identifies the exact observation: rate, window, status, counts and
// source fingerprint. Replaying the same observation hits the events.dedupe_key
// UNIQUE constraint and appends nothing.
func (o Observation) DedupeKey() string {
	return fmt.Sprintf("%s%s:%d:%s:%d:%d:%s", DedupePrefix, o.RateName, o.WindowMS,
		o.Status, o.Numerator, o.Denominator, o.fingerprintToken())
}

type observationPayload struct {
	Observation
	DedupeKey string `json:"dedupe_key"`
	Writer    string `json:"writer"`
}

// PayloadJSON is the bounded event payload written with the observation.
func (o Observation) PayloadJSON() (string, error) {
	b, err := json.Marshal(observationPayload{Observation: o, DedupeKey: o.DedupeKey(), Writer: WriterName})
	if err != nil {
		return "", err
	}
	if len(b) > maxObservationBytes {
		return "", fmt.Errorf("%s: payload %d bytes exceeds %d", o.RateName, len(b), maxObservationBytes)
	}
	return string(b), nil
}

// Persisted is one reader row: the observation plus its event identity.
type Persisted struct {
	Observation
	Seq        int64  `json:"seq"`
	EventID    string `json:"event_id"`
	OccurredAt int64  `json:"occurred_at"`
	ReceivedAt int64  `json:"received_at"`
	DedupeKey  string `json:"dedupe_key"`
}

// WriteResult reports the writer's before/after ledger counts. New is derived
// from the ledger delta, not from a caller-supplied number.
type WriteResult struct {
	Requested int              `json:"requested"`
	New       int              `json:"new"`
	Existing  int              `json:"existing"`
	Before    int              `json:"before"`
	After     int              `json:"after"`
	Events    []bridgedb.Event `json:"events"`
}

func countRateEvents(ctx context.Context, st *bridgedb.Store) (int, error) {
	after := int64(0)
	total := 0
	for {
		events, err := st.QueryEvents(ctx, bridgedb.EventQuery{Kind: EventKind, AfterSeq: after, Limit: 1000})
		if err != nil {
			return 0, err
		}
		total += len(events)
		if len(events) < 1000 {
			return total, nil
		}
		after = events[len(events)-1].Seq
	}
}

// Write validates the whole batch first, then appends through the production
// AppendEvent writer. Each row is idempotent by dedupe key; callers that need
// all-or-nothing semantics must treat a partial error as retryable (a retry
// hits the same keys).
func Write(ctx context.Context, st *bridgedb.Store, observations []Observation) (WriteResult, error) {
	seen := map[string]bool{}
	for i, o := range observations {
		if err := o.Validate(); err != nil {
			return WriteResult{}, fmt.Errorf("observation %d: %w", i, err)
		}
		if seen[o.RateName] {
			return WriteResult{}, fmt.Errorf("observation %d: duplicate rate %q in one batch", i, o.RateName)
		}
		seen[o.RateName] = true
	}
	before, err := countRateEvents(ctx, st)
	if err != nil {
		return WriteResult{}, fmt.Errorf("count before write: %w", err)
	}
	events := make([]bridgedb.Event, 0, len(observations))
	for _, o := range observations {
		payload, err := o.PayloadJSON()
		if err != nil {
			return WriteResult{}, err
		}
		ev, err := st.AppendEvent(ctx, bridgedb.EventInput{
			OccurredAt:  o.ObservedAtMS,
			Source:      bridgedb.SourceBridge,
			Level:       "info",
			Kind:        EventKind,
			Message:     "three-rate observation " + o.RateName,
			PayloadJSON: payload,
			DedupeKey:   o.DedupeKey(),
		})
		if err != nil {
			return WriteResult{}, fmt.Errorf("append %s: %w", o.RateName, err)
		}
		events = append(events, ev)
	}
	after, err := countRateEvents(ctx, st)
	if err != nil {
		return WriteResult{}, fmt.Errorf("count after write: %w", err)
	}
	newRows := after - before
	if newRows < 0 || newRows > len(observations) {
		return WriteResult{}, fmt.Errorf("ledger delta %d outside 0..%d", newRows, len(observations))
	}
	return WriteResult{
		Requested: len(observations), New: newRows, Existing: len(observations) - newRows,
		Before: before, After: after, Events: events,
	}, nil
}

// ReadLatest returns the newest observation per rate. A foreign dedupe key or a
// malformed payload under our event kind is an error, never silently skipped.
func ReadLatest(ctx context.Context, st *bridgedb.Store) ([]Persisted, error) {
	latest := map[string]Persisted{}
	after := int64(0)
	for {
		events, err := st.QueryEvents(ctx, bridgedb.EventQuery{Kind: EventKind, AfterSeq: after, Limit: 1000})
		if err != nil {
			return nil, err
		}
		for _, ev := range events {
			if !strings.HasPrefix(ev.DedupeKey, DedupePrefix) {
				return nil, fmt.Errorf("event seq %d has foreign dedupe key %q", ev.Seq, ev.DedupeKey)
			}
			var p observationPayload
			if err := json.Unmarshal([]byte(ev.PayloadJSON), &p); err != nil {
				return nil, fmt.Errorf("event seq %d payload: %w", ev.Seq, err)
			}
			o := p.Observation
			if err := o.Validate(); err != nil {
				return nil, fmt.Errorf("event seq %d payload: %w", ev.Seq, err)
			}
			if p.DedupeKey != "" && p.DedupeKey != ev.DedupeKey {
				return nil, fmt.Errorf("event seq %d payload key %q != row key %q", ev.Seq, p.DedupeKey, ev.DedupeKey)
			}
			if cur, ok := latest[o.RateName]; ok && cur.Seq > ev.Seq {
				continue
			}
			latest[o.RateName] = Persisted{
				Observation: o, Seq: ev.Seq, EventID: ev.EventID,
				OccurredAt: ev.OccurredAt, ReceivedAt: ev.ReceivedAt, DedupeKey: ev.DedupeKey,
			}
		}
		if len(events) < 1000 {
			break
		}
		after = events[len(events)-1].Seq
	}
	out := make([]Persisted, 0, len(latest))
	for _, name := range RateNames {
		if p, ok := latest[name]; ok {
			out = append(out, p)
			delete(latest, name)
		}
	}
	extra := make([]string, 0, len(latest))
	for name := range latest {
		extra = append(extra, name)
	}
	sort.Strings(extra)
	for _, name := range extra {
		out = append(out, latest[name])
	}
	return out, nil
}

// ReconcileRow is one expected-vs-persisted comparison.
type ReconcileRow struct {
	RateName string       `json:"rate_name"`
	Class    string       `json:"row_class"`
	Reason   string       `json:"reason,omitempty"`
	Expected Observation  `json:"expected"`
	Actual   *Observation `json:"actual,omitempty"`
}

func rateEqual(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return math.Abs(*a-*b) <= 1e-9
}

// Reconcile compares expected observations with the reader's latest rows.
// Missing rows are UNKNOWN, never an implicit 0% match; extra rows are
// explicit orphan_observation UNKNOWNs.
func Reconcile(expected []Observation, latest []Persisted) []ReconcileRow {
	exp := map[string]Observation{}
	for _, o := range expected {
		exp[o.RateName] = o
	}
	act := map[string]Observation{}
	for _, p := range latest {
		act[p.RateName] = p.Observation
	}
	rows := make([]ReconcileRow, 0, len(exp)+len(act))
	for _, name := range RateNames {
		e, ok := exp[name]
		if !ok {
			continue
		}
		a, has := act[name]
		if !has {
			rows = append(rows, ReconcileRow{RateName: name, Class: "UNKNOWN", Reason: "no_observation", Expected: e})
			continue
		}
		row := ReconcileRow{RateName: name, Expected: e, Actual: &a}
		switch {
		case a.Status != e.Status:
			row.Class, row.Reason = "DIFF", "status"
		case e.Status == StatusUnknown:
			switch {
			case a.Rate != nil:
				row.Class, row.Reason = "DIFF", "unknown_has_rate"
			case a.UnknownReason == "":
				row.Class, row.Reason = "DIFF", "unknown_reason_missing"
			default:
				row.Class = "MATCH"
			}
		case a.Numerator != e.Numerator:
			row.Class, row.Reason = "DIFF", "numerator"
		case a.Denominator != e.Denominator:
			row.Class, row.Reason = "DIFF", "denominator"
		case !rateEqual(a.Rate, e.Rate):
			row.Class, row.Reason = "DIFF", "rate"
		default:
			row.Class = "MATCH"
		}
		rows = append(rows, row)
	}
	for _, p := range latest {
		if _, ok := exp[p.RateName]; ok {
			continue
		}
		a := p.Observation
		rows = append(rows, ReconcileRow{RateName: p.RateName, Class: "UNKNOWN", Reason: "orphan_observation", Actual: &a})
	}
	return rows
}

// Check is one machine-readable acceptance result from a Wire batch.
type Check struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Detail string `json:"detail"`
}

// WireResult is the writer+reader+reconcile evidence for one batch.
type WireResult struct {
	OK          bool           `json:"ok"`
	Before      int            `json:"before"`
	Written     int            `json:"written"`
	AfterWrite  int            `json:"after_write"`
	ReplayNew   int            `json:"replay_new"`
	AfterReplay int            `json:"after_replay"`
	DedupeKeys  []string       `json:"dedupe_keys"`
	Latest      []Persisted    `json:"latest"`
	Reconcile   []ReconcileRow `json:"reconcile"`
	Checks      []Check        `json:"checks"`
}

func pass(id, detail string) Check { return Check{ID: id, Status: "PASS", Detail: detail} }
func fail(id, detail string) Check { return Check{ID: id, Status: "FAIL", Detail: detail} }

// Wire runs the writer, reader and reconciliation in one batch, then replays
// the same observations to prove the dedupe key is idempotent.
func Wire(ctx context.Context, st *bridgedb.Store, observations []Observation) (WireResult, error) {
	write, err := Write(ctx, st, observations)
	if err != nil {
		return WireResult{}, err
	}
	latest, err := ReadLatest(ctx, st)
	if err != nil {
		return WireResult{}, err
	}
	rows := Reconcile(observations, latest)
	replay, err := Write(ctx, st, observations)
	if err != nil {
		return WireResult{}, err
	}

	keys := make([]string, 0, len(observations))
	keySet := map[string]bool{}
	for _, o := range observations {
		k := o.DedupeKey()
		keys = append(keys, k)
		keySet[k] = true
	}
	res := WireResult{
		Before: write.Before, Written: write.New, AfterWrite: write.After,
		ReplayNew: replay.New, AfterReplay: replay.After,
		DedupeKeys: keys, Latest: latest, Reconcile: rows,
	}
	if write.New+write.Existing == len(observations) && write.After-write.Before == write.New {
		res.Checks = append(res.Checks, pass("wire.writer", fmt.Sprintf("requested=%d new=%d existing=%d ledger %d->%d",
			write.Requested, write.New, write.Existing, write.Before, write.After)))
	} else {
		res.Checks = append(res.Checks, fail("wire.writer", fmt.Sprintf("requested=%d new=%d existing=%d ledger %d->%d",
			write.Requested, write.New, write.Existing, write.Before, write.After)))
	}
	if replay.New == 0 && replay.After == write.After {
		res.Checks = append(res.Checks, pass("wire.dedup", fmt.Sprintf("replay new=0 ledger stays %d", replay.After)))
	} else {
		res.Checks = append(res.Checks, fail("wire.dedup", fmt.Sprintf("replay new=%d ledger %d->%d", replay.New, write.After, replay.After)))
	}
	if len(latest) == len(observations) {
		res.Checks = append(res.Checks, pass("wire.reader", fmt.Sprintf("latest rows=%d", len(latest))))
	} else {
		res.Checks = append(res.Checks, fail("wire.reader", fmt.Sprintf("latest rows=%d want %d", len(latest), len(observations))))
	}
	diffs := 0
	for _, r := range rows {
		if r.Class != "MATCH" {
			diffs++
		}
	}
	if diffs == 0 && len(rows) == len(observations) {
		res.Checks = append(res.Checks, pass("wire.reconcile", fmt.Sprintf("rows=%d all MATCH", len(rows))))
	} else {
		res.Checks = append(res.Checks, fail("wire.reconcile", fmt.Sprintf("rows=%d non-MATCH=%d", len(rows), diffs)))
	}
	badTruth := 0
	for _, o := range observations {
		if o.Status == StatusOK && (o.Denominator <= 0 || o.Rate == nil) {
			badTruth++
		}
		if o.Status == StatusUnknown && (o.Rate != nil || o.UnknownReason == "") {
			badTruth++
		}
	}
	if badTruth == 0 {
		res.Checks = append(res.Checks, pass("wire.real_or_unknown", "every rate is a real row or an explicit UNKNOWN"))
	} else {
		res.Checks = append(res.Checks, fail("wire.real_or_unknown", fmt.Sprintf("bad observations=%d", badTruth)))
	}
	if len(keySet) == len(keys) {
		res.Checks = append(res.Checks, pass("wire.dedupe_key_unique", fmt.Sprintf("unique keys=%d", len(keySet))))
	} else {
		res.Checks = append(res.Checks, fail("wire.dedupe_key_unique", fmt.Sprintf("keys=%d unique=%d", len(keys), len(keySet))))
	}
	res.OK = true
	for _, c := range res.Checks {
		if c.Status != "PASS" {
			res.OK = false
		}
	}
	return res, nil
}
