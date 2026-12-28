package lanequeue

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"
)

// Admission (composition) control for the lane queue: cred > infra >
// project, infra at least half of the slot limit while infra work is
// queued, okx at most one third. This is the first cut of queue true
// scheduling (PLAN §1.3): the machinery (claim CAS/fencing/pause/refill)
// already existed, but nothing checked ticket composition — priority +
// task_class were pass-through and ordering was priority only.
//
// Category is derived from the task_class prefix (cred./infra./okx./
// project.); there is no schema change. Unknown classes (including
// empty) keep an explicit "unknown" category for observability but rank
// and gate exactly like project, so unclassified work can never jump
// ahead of infra or cred.
//
// Modes (BRIDGE_LANE_ADMISSION, default audit):
//   - audit:   compute decisions, record would-skip decisions as events
//     and in TickResult, but dispatch exactly as before.
//   - enforce: skipped tickets stay queued this tick; admitted tickets
//     claim in admission rank order.
//   - off:     legacy behavior, no decisions, no events.
//
// An unrecognized mode value falls back to audit: a typo must neither
// silently enforce nor silently disable auditing.

type AdmissionMode string

const (
	AdmissionAudit   AdmissionMode = "audit"
	AdmissionEnforce AdmissionMode = "enforce"
	AdmissionOff     AdmissionMode = "off"
)

// AdmissionEnv is the environment variable selecting the admission mode.
const AdmissionEnv = "BRIDGE_LANE_ADMISSION"

// ParseAdmissionMode normalizes a mode string; empty/invalid means audit.
func ParseAdmissionMode(v string) AdmissionMode {
	switch AdmissionMode(strings.ToLower(strings.TrimSpace(v))) {
	case AdmissionEnforce:
		return AdmissionEnforce
	case AdmissionOff:
		return AdmissionOff
	default:
		return AdmissionAudit
	}
}

// AdmissionCategory is the composition class derived from task_class.
type AdmissionCategory string

const (
	CategoryCred    AdmissionCategory = "cred"
	CategoryInfra   AdmissionCategory = "infra"
	CategoryOKX     AdmissionCategory = "okx"
	CategoryProject AdmissionCategory = "project"
	CategoryUnknown AdmissionCategory = "unknown"
)

// CategoryOf derives the admission category from a task_class prefix:
// the first dot segment, case-insensitive ("infra.spawn" -> infra, a
// bare "infra" also counts). Anything else is unknown.
func CategoryOf(taskClass string) AdmissionCategory {
	seg := strings.ToLower(strings.TrimSpace(taskClass))
	if i := strings.IndexByte(seg, '.'); i >= 0 {
		seg = seg[:i]
	}
	switch AdmissionCategory(seg) {
	case CategoryCred, CategoryInfra, CategoryOKX, CategoryProject:
		return AdmissionCategory(seg)
	default:
		return CategoryUnknown
	}
}

// AdmissionAgingAfter is the queued wait after which a ticket rises one
// rank (never above cred). Source: PLAN §1.3 / fleet rule that stalls
// over 2h must be named and pushed the same round; aging is the queue's
// mechanical form of that push, so old project work eventually outranks
// fresh project/okx work instead of starving behind it.
const AdmissionAgingAfter = 2 * time.Hour

// Decision reason codes. Admit is the only admit reason; the Aged flag
// and Rank on the decision carry the aging detail.
const (
	AdmissionAdmit         = "admit"
	AdmissionSkipInfraHalf = "infra_half_pending"
	AdmissionSkipOKXThird  = "okx_third_cap"
)

// EventAdmissionDecision is the events-table kind for a recorded
// would-skip (audit) or skip (enforce) decision. Admits are already
// observable via granted/dispatched events, so only skips are recorded;
// repeats of the same skip for a still-queued ticket are suppressed (see
// recordAdmissionSkips) so a long infra backlog cannot grow the events
// table every tick.
const EventAdmissionDecision = "admission_decision"

// baseRank orders categories: cred highest, then infra, then okx (a
// capped slice of project work), then project/unknown.
func (c AdmissionCategory) baseRank() int {
	switch c {
	case CategoryCred:
		return 0
	case CategoryInfra:
		return 1
	case CategoryOKX:
		return 2
	default: // project, unknown
		return 3
	}
}

// AdmissionDecision is the per-ticket outcome of DecideAdmission, in
// claim order.
type AdmissionDecision struct {
	TicketID   string            `json:"ticket_id"`
	DispatchID string            `json:"dispatch_id"`
	Category   AdmissionCategory `json:"category"`
	Rank       int               `json:"rank"`
	Aged       bool              `json:"aged,omitempty"`
	Admit      bool              `json:"admit"`
	Reason     string            `json:"reason"`
}

// AdmissionSummary is the tick-level admission snapshot attached to
// TickResult: mode, the slot limit the composition was judged against,
// active/ready composition at first evaluation, and every distinct skip
// decision seen during the tick.
type AdmissionSummary struct {
	Mode    AdmissionMode             `json:"mode"`
	Limit   int                       `json:"limit"`
	Active  map[AdmissionCategory]int `json:"active,omitempty"`
	Ready   map[AdmissionCategory]int `json:"ready,omitempty"`
	Skipped []AdmissionDecision       `json:"skipped,omitempty"`
}

func ceilDiv(n, d int) int {
	if n <= 0 {
		return 0
	}
	return (n + d - 1) / d
}

// DecideAdmission is the pure admission function: given the ready
// (eligible queued) tickets, the active composition (granted+dispatched
// counts by category), the slot limit, and now, it returns one decision
// per ready ticket in claim order (effective rank, then priority DESC,
// enqueued ASC, ticket_id — the legacy order within a rank).
//
// Rules (the infra-half gate is judged on the snapshot composition;
// the okx cap is a sequential simulation in claim order, admitted okx
// joining the virtual active composition):
//   - cred always admits and ranks first, over any priority.
//   - If infra tickets are queued and infra active is below
//     ceil(limit/2), non-infra/non-cred tickets skip this tick
//     (infra_half_pending) and stay queued — the whole tick, even though
//     the queued infra claims first within it; the dispatcher freezes
//     the snapshot skip set for the tick. Next tick, with infra active
//     at the half or infra supply exhausted, project work fills
//     normally: the gate holds slots for queued infra, it does not idle
//     slots when no infra work exists.
//   - okx admits only while virtual okx active is below
//     ceil(limit/3); beyond that okx skips (okx_third_cap) and stays
//     queued while other categories continue.
//   - A ticket queued longer than AdmissionAgingAfter rises one rank,
//     floored at infra rank: aging never lifts anything over cred, and
//     category (hence the infra-half and okx gates) does not change.
//   - limit <= 0 means unlimited (0 = no cap, the standing convention):
//     no composition truncation at all, every ticket admits; rank order
//     still applies. No finite cap is invented here.
func DecideAdmission(ready []Ticket, active map[AdmissionCategory]int, limit int, now time.Time) []AdmissionDecision {
	type entry struct {
		ticket Ticket
		dec    AdmissionDecision
	}
	entries := make([]entry, 0, len(ready))
	for _, t := range ready {
		cat := CategoryOf(t.TaskClass)
		rank := cat.baseRank()
		aged := t.EnqueuedAtMS > 0 && now.Sub(time.UnixMilli(t.EnqueuedAtMS)) > AdmissionAgingAfter
		if aged && rank > 1 {
			rank-- // one rank up, never above cred (rank 0) or into it
		}
		entries = append(entries, entry{ticket: t, dec: AdmissionDecision{
			TicketID: t.TicketID, DispatchID: t.DispatchID,
			Category: cat, Rank: rank, Aged: aged,
			Admit: true, Reason: AdmissionAdmit,
		}})
	}
	sort.SliceStable(entries, func(i, j int) bool {
		a, b := entries[i], entries[j]
		if a.dec.Rank != b.dec.Rank {
			return a.dec.Rank < b.dec.Rank
		}
		if a.ticket.Priority != b.ticket.Priority {
			return a.ticket.Priority > b.ticket.Priority
		}
		if a.ticket.EnqueuedAtMS != b.ticket.EnqueuedAtMS {
			return a.ticket.EnqueuedAtMS < b.ticket.EnqueuedAtMS
		}
		return a.ticket.TicketID < b.ticket.TicketID
	})

	virtual := make(map[AdmissionCategory]int, len(active))
	for cat, n := range active {
		virtual[cat] = n
	}
	infraQueued := 0
	for _, e := range entries {
		if e.dec.Category == CategoryInfra {
			infraQueued++
		}
	}
	infraHalf := ceilDiv(limit, 2)
	okxCap := ceilDiv(limit, 3)
	infraHalfPending := limit > 0 && infraQueued > 0 && active[CategoryInfra] < infraHalf

	out := make([]AdmissionDecision, 0, len(entries))
	for _, e := range entries {
		dec := e.dec
		if limit > 0 {
			switch dec.Category {
			case CategoryCred, CategoryInfra:
				// always admits
			default:
				if infraHalfPending {
					dec.Admit = false
					dec.Reason = AdmissionSkipInfraHalf
				} else if dec.Category == CategoryOKX && virtual[CategoryOKX] >= okxCap {
					dec.Admit = false
					dec.Reason = AdmissionSkipOKXThird
				}
			}
		}
		if dec.Admit {
			virtual[dec.Category]++
		}
		out = append(out, dec)
	}
	return out
}

func compositionOf(tickets []Ticket) map[AdmissionCategory]int {
	out := map[AdmissionCategory]int{}
	for _, t := range tickets {
		out[CategoryOf(t.TaskClass)]++
	}
	return out
}

// ReadyTickets returns every eligible queued ticket (same eligibility as
// PeekNextExcluding: deadline, next-attempt, dependencies completed),
// optionally excluding env tiers, in legacy priority order. Admission
// re-ranks them; the store order only needs to be deterministic.
func (s *Store) ReadyTickets(ctx context.Context, excludedTiers map[string]bool) ([]Ticket, error) {
	now := s.nowMS()
	q := `SELECT ` + ticketCols + ` FROM tickets t
		WHERE t.state=? AND (t.deadline_ms = 0 OR t.deadline_ms > ?) AND (t.next_attempt_at_ms = 0 OR t.next_attempt_at_ms <= ?)
		AND ` + readyDependencyClause("t")
	args := []any{StateQueued, now, now, StateCompleted}
	if len(excludedTiers) > 0 {
		placeholders := make([]string, 0, len(excludedTiers))
		for tier := range excludedTiers {
			placeholders = append(placeholders, "?")
			args = append(args, tier)
		}
		q += ` AND t.env_tier NOT IN (` + strings.Join(placeholders, ",") + `)`
	}
	q += ` ORDER BY t.priority DESC, t.enqueued_at_ms ASC, t.ticket_id ASC`
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("lanequeue: ready tickets: %w", err)
	}
	out := make([]Ticket, 0)
	for rows.Next() {
		t, err := scanTicket(rows)
		if err != nil {
			rows.Close()
			return nil, fmt.Errorf("lanequeue: scan ready ticket: %w", err)
		}
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("lanequeue: ready ticket rows: %w", err)
	}
	if err := rows.Close(); err != nil {
		return nil, fmt.Errorf("lanequeue: close ready rows: %w", err)
	}
	deps, err := loadAllDeps(ctx, s.db)
	if err != nil {
		return nil, err
	}
	for i := range out {
		if len(deps[out[i].TicketID]) > 0 {
			out[i].DependsOn = deps[out[i].TicketID]
		}
	}
	return out, nil
}

// ActiveComposition counts active tickets (granted+dispatched, plus
// unresolved receiver starts in quarantine — the same population as
// ActiveSlots) by admission category.
func (s *Store) ActiveComposition(ctx context.Context) (map[AdmissionCategory]int, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT t.task_class FROM tickets t WHERE t.state IN (?,?) OR EXISTS
		 (SELECT 1 FROM dispatch_starts a WHERE a.ticket_id=t.ticket_id AND a.terminal_receipt_ref='')`,
		StateGranted, StateDispatched)
	if err != nil {
		return nil, fmt.Errorf("lanequeue: active composition: %w", err)
	}
	defer rows.Close()
	out := map[AdmissionCategory]int{}
	for rows.Next() {
		var class string
		if err := rows.Scan(&class); err != nil {
			return nil, fmt.Errorf("lanequeue: scan active composition: %w", err)
		}
		out[CategoryOf(class)]++
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("lanequeue: active composition rows: %w", err)
	}
	return out, nil
}

// recordAdmissionSkips appends one admission_decision event per skipped
// ticket, suppressing an exact repeat (same mode+reason) when it is
// still the ticket's latest event: a ticket held by the same gate tick
// after tick records once, not every tick. Any intervening event
// (granted/requeued/...) re-arms recording. Best effort like recordEvent:
// a failed audit write must not block dispatch.
func (s *Store) recordAdmissionSkips(ctx context.Context, mode AdmissionMode, skipped []AdmissionDecision, limit int, active map[AdmissionCategory]int) {
	for _, d := range skipped {
		detail := fmt.Sprintf("mode=%s reason=%s category=%s rank=%d aged=%t limit=%d active_infra=%d active_okx=%d",
			mode, d.Reason, d.Category, d.Rank, d.Aged, limit, active[CategoryInfra], active[CategoryOKX])
		var lastKind, lastDetail string
		err := s.db.QueryRowContext(ctx,
			`SELECT kind, detail FROM events WHERE ticket_id=? ORDER BY id DESC LIMIT 1`,
			d.TicketID).Scan(&lastKind, &lastDetail)
		if err == nil && lastKind == EventAdmissionDecision &&
			strings.HasPrefix(lastDetail, fmt.Sprintf("mode=%s reason=%s ", mode, d.Reason)) {
			continue
		}
		s.recordEvent(ctx, d.TicketID, d.DispatchID, EventAdmissionDecision, detail)
	}
}

// admissionMode resolves the engine's mode: explicit Engine field wins,
// then BRIDGE_LANE_ADMISSION, then the audit default.
func (e *Engine) admissionMode() AdmissionMode {
	if strings.TrimSpace(e.AdmissionMode) != "" {
		return ParseAdmissionMode(e.AdmissionMode)
	}
	return ParseAdmissionMode(os.Getenv(AdmissionEnv))
}
