// Package diskalert is the read-side consumer for the disk-watermark alert
// lane. The lane-inbox is the single source of truth: deploy/
// disk-watermark-governor.py (and deploy/disk-retention.py when wired) are
// the writers, and this package only reads. It never writes an event and
// never advances the persisted wake watermark.
//
// The consumer exists so a critical disk alert is observable by the keeper /
// dash owner instead of sitting in a lane directory that nobody inspects.
// Missing or unreadable evidence is reported as UNKNOWN with nil numeric
// fields, never as a synthetic 0.
package diskalert

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/laneinbox"
)

// LaneID is the lane-inbox lane written by the disk watermark governor.
const LaneID = "disk-watermark-alerts"

// CriticalMarker is the marker written on a critical disk watermark alert.
const CriticalMarker = "DISK-WATERMARK-CRITICAL-ALERT"

// DefaultMaxAge is how long an alert observation stays "fresh". The governor
// runs on a short timer; an older event is still surfaced but marked stale so
// the keeper does not mistake an old observation for a live one.
const DefaultMaxAge = 30 * time.Minute

// State values. no_data/unknown carry no numeric evidence.
const (
	StateCritical = "critical"
	StateOK       = "ok"
	StateInfo     = "info"
	StateNoData   = "no_data"
	StateUnknown  = "unknown"
)

// Freshness values. unknown means the event time could not be trusted.
const (
	FreshnessFresh   = "fresh"
	FreshnessStale   = "stale"
	FreshnessUnknown = "unknown"
)

// Status is the disk alert consumer view, safe to marshal directly.
type Status struct {
	LaneID     string   `json:"lane_id"`
	Path       string   `json:"path"`
	Available  bool     `json:"available"`
	Present    bool     `json:"present"`
	Baseline   bool     `json:"baseline"`
	State      string   `json:"state"`
	Freshness  string   `json:"freshness"`
	MaxSeq     *int     `json:"max_seq,omitempty"`
	Watermark  *int     `json:"watermark,omitempty"`
	Unacked    *int     `json:"unacked,omitempty"`
	LatestSeq  *int     `json:"latest_seq,omitempty"`
	LatestAtMS *int64   `json:"latest_at_ms,omitempty"`
	AgeS       *int64   `json:"age_s,omitempty"`
	Marker     string   `json:"marker,omitempty"`
	Summary    string   `json:"summary,omitempty"`
	FreeBytes  *int64   `json:"free_bytes,omitempty"`
	FreeGiB    *float64 `json:"free_gib,omitempty"`
	Error      string   `json:"error,omitempty"`
}

type payload struct {
	FreeBytes json.RawMessage `json:"free_bytes"`
	FreeGiB   json.RawMessage `json:"free_gib"`
}

// Read consumes the disk alert lane under inboxRoot. now is the observation
// clock (zero => time.Now).
func Read(inboxRoot string, now time.Time) Status {
	if now.IsZero() {
		now = time.Now()
	}
	view := laneinbox.ViewLane(laneinbox.Config{
		Root: inboxRoot,
		Now:  func() time.Time { return now },
	}, LaneID, 1)

	out := Status{
		LaneID:    LaneID,
		Path:      filepath.Join(inboxRoot, LaneID),
		Available: view.Available,
		Present:   view.Present,
		Baseline:  view.Baseline,
		State:     StateNoData,
		Freshness: FreshnessUnknown,
		Watermark: view.Watermark,
		Unacked:   view.Unacked,
	}
	if view.Present {
		maxSeq := view.MaxSeq
		out.MaxSeq = &maxSeq
	}
	errs := append([]string(nil), view.Errors...)
	if !view.Available {
		// Absent inbox is no_data (normal before any alert); an existing but
		// unreadable root is unknown, not a trustworthy empty result.
		out.State = StateNoData
		if view.RootExists {
			out.State = StateUnknown
		}
		out.Error = strings.Join(errs, "; ")
		return out
	}
	if len(view.Events) == 0 {
		// A readable lane with no valid event is no_data, unless the scan
		// itself saw malformed files: then we cannot claim "nothing there".
		if len(errs) > 0 {
			out.State = StateUnknown
		}
		out.Error = strings.Join(errs, "; ")
		return out
	}

	ev := view.Events[0]
	seq := ev.Seq
	out.LatestSeq = &seq
	out.Marker = ev.Marker
	out.Summary = ev.Summary
	switch ev.Kind {
	case "blocked":
		out.State = StateCritical
	case "done":
		out.State = StateOK
	default:
		out.State = StateInfo
	}

	at, err := time.Parse("20060102T150405Z", ev.TS)
	switch {
	case err != nil:
		errs = append(errs, fmt.Sprintf("event %s: parse ts %q: %v", filepath.Base(ev.File), ev.TS, err))
	case at.After(now):
		errs = append(errs, fmt.Sprintf("event %s: ts %s is in the future", filepath.Base(ev.File), at.Format(time.RFC3339)))
	default:
		ms := at.UnixMilli()
		age := int64(now.Sub(at).Seconds())
		out.LatestAtMS = &ms
		out.AgeS = &age
		if age <= int64(DefaultMaxAge.Seconds()) {
			out.Freshness = FreshnessFresh
		} else {
			out.Freshness = FreshnessStale
		}
	}
	if pe := ev.ParseErr; pe != "" {
		errs = append(errs, pe)
	}
	if b, err := readCapped(ev.File); err != nil {
		errs = append(errs, fmt.Sprintf("read payload: %v", err))
	} else {
		var p payload
		if err := json.Unmarshal(b, &p); err != nil {
			errs = append(errs, fmt.Sprintf("parse payload: %v", err))
		} else {
			out.FreeBytes, out.FreeGiB = parseFree(p, &errs)
		}
	}
	out.Error = strings.Join(errs, "; ")
	return out
}

func readCapped(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, 1<<20))
}

// parseFree keeps only real, non-negative payload numbers. A missing field
// stays nil (UNKNOWN); a present 0 is a real measurement and is kept.
func parseFree(p payload, errs *[]string) (*int64, *float64) {
	var bytes *int64
	var gib *float64
	if len(p.FreeBytes) > 0 && string(p.FreeBytes) != "null" {
		var n int64
		if err := json.Unmarshal(p.FreeBytes, &n); err != nil {
			*errs = append(*errs, fmt.Sprintf("parse free_bytes: %v", err))
		} else if n < 0 {
			*errs = append(*errs, fmt.Sprintf("free_bytes %d is negative", n))
		} else {
			bytes = &n
		}
	}
	if len(p.FreeGiB) > 0 && string(p.FreeGiB) != "null" {
		var f float64
		if err := json.Unmarshal(p.FreeGiB, &f); err != nil {
			*errs = append(*errs, fmt.Sprintf("parse free_gib: %v", err))
		} else if f < 0 {
			*errs = append(*errs, fmt.Sprintf("free_gib %g is negative", f))
		} else {
			gib = &f
		}
	}
	return bytes, gib
}
