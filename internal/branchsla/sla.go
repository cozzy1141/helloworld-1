// Package branchsla determines branch merge/cleanup SLA from branch_events
// timestamps. It is a pure decision package: callers supply the event history
// and the clock, and persist the verdict (this lane writes it to a shadow DB
// table only; it never deletes a branch).
//
// The clock is the event time in branch_events (create/merged/docs-filed/
// delete/recreate), never the time a row happened to be ingested. A missing
// anchor is UNKNOWN, never age 0 and never a pass. A same-name recreate starts
// a new life: events before the latest recreate (or create after delete) are
// not inherited.
package branchsla

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/branchlifecycle"
)

// Event kinds. They mirror the 7856 branch_events vocabulary; the shared
// branchlifecycle package is the single definition.
const (
	EventCreate    = branchlifecycle.EventCreate
	EventMerged    = branchlifecycle.EventMerged
	EventDocsFiled = branchlifecycle.EventDocsFiled
	EventDelete    = branchlifecycle.EventDelete
	EventRecreate  = branchlifecycle.EventRecreate
)

// ValidEventKind reports whether kind is one of the closed event set.
func ValidEventKind(kind string) bool { return branchlifecycle.ValidEventKind(kind) }

// Event is one branch lifecycle observation. At is the event time (the clock
// source); Source names where that timestamp came from (for example
// "git-reflog", "broker-audit" or "lane-inbox"). Head is the observed head.
type Event struct {
	Repo   string    `json:"repo"`
	Branch string    `json:"branch"`
	Head   string    `json:"head"`
	Kind   string    `json:"kind"`
	At     time.Time `json:"at"`
	Source string    `json:"source"`
}

// Policy holds the SLA windows. The zero value is not valid; use DefaultPolicy.
type Policy struct {
	PendingWarn    time.Duration `json:"pending_warn"`    // queue >2h -> warn
	PendingP0      time.Duration `json:"pending_p0"`      // queue >6h -> P0
	MergedDelete   time.Duration `json:"merged_delete"`   // merged, not deleted >2h -> overdue
	DocsDelete     time.Duration `json:"docs_delete"`     // docs filed, not deleted >2h -> overdue
	InFlightZombie time.Duration `json:"inflight_zombie"` // in flight >24h -> zombie-candidate
}

// DefaultPolicy is the task-pinned policy: 2h/6h queue, 2h delete after merge
// or docs, 24h in-flight.
func DefaultPolicy() Policy {
	return Policy{
		PendingWarn:    2 * time.Hour,
		PendingP0:      6 * time.Hour,
		MergedDelete:   2 * time.Hour,
		DocsDelete:     2 * time.Hour,
		InFlightZombie: 24 * time.Hour,
	}
}

// Validate fails closed on an open or nonsensical policy.
func (p Policy) Validate() error {
	if p.PendingWarn <= 0 || p.PendingP0 <= 0 || p.MergedDelete <= 0 || p.DocsDelete <= 0 || p.InFlightZombie <= 0 {
		return fmt.Errorf("branchsla: every window must be positive: %+v", p)
	}
	if p.PendingWarn >= p.PendingP0 {
		return fmt.Errorf("branchsla: pending warn %s must be below P0 %s", p.PendingWarn, p.PendingP0)
	}
	if p.PendingP0 >= p.InFlightZombie {
		return fmt.Errorf("branchsla: pending P0 %s must be below zombie %s", p.PendingP0, p.InFlightZombie)
	}
	return nil
}

// State is the primary SLA state. It is a closed set.
type State string

const (
	StateOK              State = "ok"
	StatePending         State = "pending"
	StateWarn            State = "warn"
	StateP0              State = "p0"
	StateOverdue         State = "overdue"
	StateZombieCandidate State = "zombie-candidate"
	StateUnknown         State = "unknown"
)

// Reason codes. They are stable machine output and are stored in the DB.
const (
	ReasonDeleted              = "deleted"
	ReasonPendingUnderWarn     = "pending-under-2h"
	ReasonPendingWarn          = "pending-over-2h"
	ReasonPendingP0            = "pending-over-6h"
	ReasonMergedNotDeleted     = "merged-not-deleted-over-2h"
	ReasonDocsNotDeleted       = "docs-filed-not-deleted-over-2h"
	ReasonInFlightZombie       = "inflight-over-24h"
	ReasonMergedAwaitingDelete = "merged-awaiting-delete"
	ReasonDocsAwaitingDelete   = "docs-filed-awaiting-delete"
	ReasonNoEvents             = "no-events"
	ReasonMissingAnchor        = "missing-anchor-event"
	ReasonMissingEventTime     = "missing-event-time"
	ReasonFutureAnchor         = "future-anchor-event"
	ReasonMissingAfterDelete   = "missing-create-after-delete"
)

// Input is one branch's evidence.
type Input struct {
	Repo   string  `json:"repo"`
	Branch string  `json:"branch"`
	Head   string  `json:"head"`
	Events []Event `json:"events"`
}

// Verdict is the determination written to the shadow metrics row.
type Verdict struct {
	Repo         string        `json:"repo"`
	Branch       string        `json:"branch"`
	Head         string        `json:"head"`
	State        State         `json:"state"`
	Reason       string        `json:"reason"`
	AnchorKind   string        `json:"anchor_kind,omitempty"`
	AnchorAt     time.Time     `json:"anchor_at,omitempty"`
	AnchorSource string        `json:"anchor_source,omitempty"`
	Age          time.Duration `json:"age"`
	HasAge       bool          `json:"has_age"`
	EventCount   int           `json:"event_count"`
}

// AgeSeconds is the persisted integer form (0 when HasAge is false, never a
// synthesized age).
func (v Verdict) AgeSeconds() int64 {
	if !v.HasAge {
		return 0
	}
	return int64(v.Age / time.Second)
}

// Determine applies the policy. now is injected; events with another branch
// (or another non-empty repo) are ignored. An event without a timestamp is
// unusable evidence and makes the result UNKNOWN rather than age 0.
func Determine(in Input, now time.Time, p Policy) (Verdict, error) {
	if strings.TrimSpace(in.Branch) == "" {
		return Verdict{}, errors.New("branchsla: branch is required")
	}
	if now.IsZero() {
		return Verdict{}, errors.New("branchsla: now is required")
	}
	if err := p.Validate(); err != nil {
		return Verdict{}, err
	}
	v := Verdict{Repo: in.Repo, Branch: in.Branch, Head: in.Head}
	events := make([]Event, 0, len(in.Events))
	for _, e := range in.Events {
		if e.Branch != "" && e.Branch != in.Branch {
			continue
		}
		if e.Repo != "" && in.Repo != "" && e.Repo != in.Repo {
			continue
		}
		if e.At.IsZero() {
			v.State, v.Reason = StateUnknown, ReasonMissingEventTime
			return v, nil
		}
		if !ValidEventKind(e.Kind) {
			continue
		}
		events = append(events, e)
	}
	v.EventCount = len(events)
	if len(events) == 0 {
		v.State, v.Reason = StateUnknown, ReasonNoEvents
		return v, nil
	}
	sort.SliceStable(events, func(i, j int) bool { return events[i].At.Before(events[j].At) })

	seg, anchor := segment(events)
	if anchor != nil {
		v.AnchorKind, v.AnchorAt, v.AnchorSource = anchor.Kind, anchor.At, anchor.Source
	}
	// A delete at the end of the segment closes the branch. A later event
	// without a create/recreate is not evidence of a new life.
	lastDelete := -1
	for i, e := range seg {
		if e.Kind == EventDelete {
			lastDelete = i
		}
	}
	if lastDelete >= 0 {
		after := seg[lastDelete+1:]
		if len(after) == 0 {
			d := seg[lastDelete]
			v.State, v.Reason = StateOK, ReasonDeleted
			v.AnchorKind, v.AnchorAt, v.AnchorSource = d.Kind, d.At, d.Source
			v.Age, v.HasAge = now.Sub(d.At), true
			if v.Age < 0 {
				v.Age, v.HasAge = 0, false
			}
			return v, nil
		}
		hasNewLife := false
		for _, e := range after {
			if e.Kind == EventCreate || e.Kind == EventRecreate {
				hasNewLife = true
				break
			}
		}
		if !hasNewLife {
			v.State, v.Reason = StateUnknown, ReasonMissingAfterDelete
			return v, nil
		}
	}

	var merged, docs *Event
	for i := range seg {
		e := &seg[i]
		if e.Kind == EventMerged {
			merged = e
		}
		if e.Kind == EventDocsFiled {
			docs = e
		}
	}

	// merged/docs clocks are checked before in-flight: once a branch is
	// merged (or docs filed), "not deleted" is the actionable failure.
	if docs != nil {
		age := now.Sub(docs.At)
		if age < 0 {
			v.State, v.Reason = StateUnknown, ReasonFutureAnchor
			v.AnchorKind, v.AnchorAt, v.AnchorSource = docs.Kind, docs.At, docs.Source
			return v, nil
		}
		if age > p.DocsDelete {
			v.State, v.Reason = StateOverdue, ReasonDocsNotDeleted
			v.AnchorKind, v.AnchorAt, v.AnchorSource = docs.Kind, docs.At, docs.Source
			v.Age, v.HasAge = age, true
			return v, nil
		}
	}
	if merged != nil {
		age := now.Sub(merged.At)
		if age < 0 {
			v.State, v.Reason = StateUnknown, ReasonFutureAnchor
			v.AnchorKind, v.AnchorAt, v.AnchorSource = merged.Kind, merged.At, merged.Source
			return v, nil
		}
		if age > p.MergedDelete {
			v.State, v.Reason = StateOverdue, ReasonMergedNotDeleted
			v.AnchorKind, v.AnchorAt, v.AnchorSource = merged.Kind, merged.At, merged.Source
			v.Age, v.HasAge = age, true
			return v, nil
		}
	}
	if merged == nil && anchor != nil {
		age := now.Sub(anchor.At)
		if age < 0 {
			v.State, v.Reason = StateUnknown, ReasonFutureAnchor
			return v, nil
		}
		if age > p.InFlightZombie {
			v.State, v.Reason = StateZombieCandidate, ReasonInFlightZombie
			v.Age, v.HasAge = age, true
			return v, nil
		}
	}
	if merged != nil || docs != nil {
		// Within the delete window: report the older pending-delete anchor.
		best := merged
		reason := ReasonMergedAwaitingDelete
		if docs != nil && (best == nil || docs.At.Before(best.At)) {
			best, reason = docs, ReasonDocsAwaitingDelete
		}
		v.State, v.Reason = StateOK, reason
		v.AnchorKind, v.AnchorAt, v.AnchorSource = best.Kind, best.At, best.Source
		v.Age, v.HasAge = now.Sub(best.At), true
		return v, nil
	}
	if anchor == nil {
		v.State, v.Reason = StateUnknown, ReasonMissingAnchor
		return v, nil
	}
	age := now.Sub(anchor.At)
	if age < 0 {
		v.State, v.Reason = StateUnknown, ReasonFutureAnchor
		return v, nil
	}
	v.Age, v.HasAge = age, true
	switch {
	case age > p.PendingP0:
		v.State, v.Reason = StateP0, ReasonPendingP0
	case age > p.PendingWarn:
		v.State, v.Reason = StateWarn, ReasonPendingWarn
	default:
		v.State, v.Reason = StatePending, ReasonPendingUnderWarn
	}
	return v, nil
}

// segment drops lives that ended in a delete or were superseded by a recreate.
// It returns the current life and its create/recreate anchor (nil when the
// history has no anchor at all).
func segment(events []Event) ([]Event, *Event) {
	start := 0
	for i := 0; i < len(events); i++ {
		switch events[i].Kind {
		case EventRecreate:
			start = i
		case EventCreate:
			for j := i - 1; j >= start; j-- {
				if events[j].Kind == EventDelete {
					start = i
					break
				}
			}
		}
	}
	seg := events[start:]
	for i := range seg {
		if seg[i].Kind == EventCreate || seg[i].Kind == EventRecreate {
			return seg, &seg[i]
		}
	}
	return seg, nil
}
