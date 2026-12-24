package lanelledger

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/laneqsink"
	"github.com/stickland1101/bridge/internal/lanequeue"
)

// ScheduleMode is the owner-side lane_queue rollout stage. off is the default;
// shadow records decisions only; single limits real writes to one project;
// full schedules every project.
type ScheduleMode string

const (
	ScheduleOff    ScheduleMode = "off"
	ScheduleShadow ScheduleMode = "shadow"
	ScheduleSingle ScheduleMode = "single"
	ScheduleFull   ScheduleMode = "full"

	DefaultScheduleReadyMin = 6
)

// NormalizeScheduleMode parses a flag/env value and rejects unknown stages
// instead of silently falling back to a more permissive one.
func NormalizeScheduleMode(raw string) (ScheduleMode, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "off", "0", "false":
		return ScheduleOff, nil
	case "shadow":
		return ScheduleShadow, nil
	case "single":
		return ScheduleSingle, nil
	case "full":
		return ScheduleFull, nil
	default:
		return "", fmt.Errorf("lanelledger: unknown schedule mode %q (want off|shadow|single|full)", raw)
	}
}

// ScheduleOptions controls one owner scheduling pass. The zero value is off.
type ScheduleOptions struct {
	Mode         string
	Project      string
	ReadyMin     int
	LeaseTTL     time.Duration
	BackoffBase  time.Duration
	BackoffMax   time.Duration
	Batch        int
	ShadowLedger string
	OwnerID      string
	AdoptMirrors bool
	KillSwitch   bool
	Now          time.Time
}

// ScheduleResult is the observable outcome of one pass. Would* counters are
// shadow-only and never imply a write.
type ScheduleResult struct {
	Mode          string   `json:"mode"`
	OwnerID       string   `json:"owner_id,omitempty"`
	Ready         int      `json:"ready"`
	ReadyMin      int      `json:"ready_min"`
	CutoverReady  bool     `json:"cutover_ready"`
	GateReason    string   `json:"gate_reason,omitempty"`
	Adopted       int      `json:"adopted,omitempty"`
	Claimed       int      `json:"claimed,omitempty"`
	Reclaimed     int      `json:"reclaimed,omitempty"`
	ReclaimFailed int      `json:"reclaim_failed,omitempty"`
	Dispatched    int      `json:"dispatched,omitempty"`
	Completed     int      `json:"completed,omitempty"`
	Failed        int      `json:"failed,omitempty"`
	WouldAdopt    int      `json:"would_adopt,omitempty"`
	WouldClaim    int      `json:"would_claim,omitempty"`
	WouldReclaim  int      `json:"would_reclaim,omitempty"`
	WouldDispatch int      `json:"would_dispatch,omitempty"`
	WouldComplete int      `json:"would_complete,omitempty"`
	// WouldDispatchable/WouldBlocked split would_claim tickets by whether
	// they could actually dispatch in real mode (prompt_ref present etc).
	WouldDispatchable int `json:"would_dispatchable,omitempty"`
	WouldBlocked      int `json:"would_blocked,omitempty"`
	ShadowLedger  string   `json:"shadow_ledger,omitempty"`
	Errors        []string `json:"errors,omitempty"`
}

type shadowEntry struct {
	TS           int64  `json:"ts_ms"`
	Mode         string `json:"mode"`
	Action       string `json:"action"`
	TicketID     string `json:"ticket_id,omitempty"`
	DispatchID   string `json:"dispatch_id,omitempty"`
	State        string `json:"state,omitempty"`
	Authority    string `json:"authority,omitempty"`
	Epoch        int64  `json:"epoch,omitempty"`
	Attempts     int    `json:"attempts,omitempty"`
	Owner        string `json:"owner,omitempty"`
	Backend      string `json:"backend,omitempty"`
	Reason       string `json:"reason,omitempty"`
	CutoverReady bool   `json:"cutover_ready"`
	// Cutover rehearsal evidence: target + dispatchability criteria so a
	// shadow run shows exactly which tickets real mode would dispatch or
	// the sink would reject. PromptRef is a reference, never prompt text.
	PromptRef    string          `json:"prompt_ref,omitempty"`
	WorkingDir   string          `json:"working_dir,omitempty"`
	Dispatchable bool            `json:"dispatchable"`
	Criteria     map[string]bool `json:"criteria,omitempty"`
}

// dispatchCriteria evaluates the conditions real dispatch imposes on a
// ticket. The sink hard-requires prompt/prompt_ref; working_dir binds the
// checkout; attempts must be within max (0 max = unlimited).
func dispatchCriteria(t bridgedb.LaneTicket) (map[string]bool, bool) {
	c := map[string]bool{
		"prompt_ref_present":  strings.TrimSpace(t.PromptRef) != "",
		"working_dir_present": strings.TrimSpace(t.WorkingDir) != "",
		"attempts_within_max": t.MaxAttempts <= 0 || t.Attempts < t.MaxAttempts,
	}
	ok := true
	for _, v := range c {
		ok = ok && v
	}
	return c, ok
}

func (o *ScheduleOptions) normalize() (ScheduleMode, error) {
	mode, err := NormalizeScheduleMode(o.Mode)
	if err != nil {
		return "", err
	}
	if o.KillSwitch {
		return ScheduleOff, nil
	}
	if mode == ScheduleSingle && strings.TrimSpace(o.Project) == "" {
		return "", errors.New("lanelledger: schedule mode single requires a project")
	}
	if o.ReadyMin <= 0 {
		o.ReadyMin = DefaultScheduleReadyMin
	}
	if o.LeaseTTL <= 0 {
		o.LeaseTTL = lanequeue.DefaultGrantLease
	}
	if o.BackoffBase <= 0 {
		o.BackoffBase = lanequeue.DefaultRetryBackoff
	}
	if o.BackoffMax <= 0 {
		o.BackoffMax = 5 * time.Minute
	}
	if o.Now.IsZero() {
		o.Now = time.Now()
	}
	if strings.TrimSpace(o.OwnerID) == "" {
		o.OwnerID = defaultScheduleOwnerID()
	}
	if mode == ScheduleShadow && strings.TrimSpace(o.ShadowLedger) == "" {
		return "", errors.New("lanelledger: shadow schedule requires a shadow ledger path")
	}
	return mode, nil
}

func defaultScheduleOwnerID() string {
	host, _ := os.Hostname()
	if host == "" {
		host = "unknown-host"
	}
	// The owner is a single-writer role guarded by a process lock, so its
	// identity must survive restarts; a PID would orphan claims on every tick.
	return "reconciler-owner:" + host
}

// RunScheduler advances the owner-driven lane_queue state machine:
//
//	queued -> granted (claim token + lease) -> dispatched -> completed/failed
//
// Expired leases are reclaimed with epoch fencing and exponential backoff.
// Shadow mode records the same decisions without writing lane_queue.
func (l *Ledger) RunScheduler(ctx context.Context, opts ScheduleOptions, dispatchLedger string) (ScheduleResult, error) {
	mode, err := opts.normalize()
	res := ScheduleResult{Mode: string(mode), ReadyMin: opts.ReadyMin, ShadowLedger: opts.ShadowLedger}
	if err != nil {
		return res, err
	}
	res.OwnerID = opts.OwnerID
	if mode == ScheduleOff {
		res.GateReason = "schedule off"
		if opts.KillSwitch {
			res.GateReason = "kill switch"
		}
		return res, nil
	}

	var workdirs []string
	if strings.TrimSpace(opts.Project) != "" {
		workdirs, err = laneqsink.WorkdirsForProject(opts.Project)
		if err != nil {
			return res, err
		}
	}

	dispatchRows, err := scanDispatchQueue(dispatchLedger)
	if err != nil {
		return res, fmt.Errorf("lanelledger: read dispatch ledger for schedule: %w", err)
	}
	dispatchByID := make(map[string]dispatchQueueRow, len(dispatchRows))
	for _, row := range dispatchRows {
		dispatchByID[row.DispatchID] = row
	}

	active, err := l.store.CountNativeLaneActive(ctx, workdirs)
	if err != nil {
		return res, err
	}
	allMirrors, err := l.store.ListAdoptableLaneMirrors(ctx, 0)
	if err != nil {
		return res, err
	}
	mirrors := filterTicketWorkdirs(allMirrors, workdirs)
	res.Ready = active + len(mirrors)
	res.CutoverReady = res.Ready >= opts.ReadyMin
	if !res.CutoverReady {
		res.GateReason = fmt.Sprintf("ready %d < min %d", res.Ready, opts.ReadyMin)
	}

	var shadow []shadowEntry
	addShadow := func(action string, t bridgedb.LaneTicket, reason, backend string) {
		criteria, dispatchable := dispatchCriteria(t)
		if action == "would_claim" {
			if dispatchable {
				res.WouldDispatchable++
			} else {
				res.WouldBlocked++
			}
		}
		shadow = append(shadow, shadowEntry{
			TS: opts.Now.UnixMilli(), Mode: string(mode), Action: action,
			TicketID: t.TicketID, DispatchID: t.DispatchID, State: t.State,
			Authority: t.Authority, Epoch: t.Epoch, Attempts: t.Attempts,
			Owner: opts.OwnerID, Backend: backend, Reason: reason,
			CutoverReady: res.CutoverReady,
			PromptRef: t.PromptRef, WorkingDir: t.WorkingDir,
			Dispatchable: dispatchable, Criteria: criteria,
		})
	}

	// 1. Reclaim expired leases. This is always safe: an expired lease has no
	// live owner, and epoch advancement fences the old claim token.
	if mode == ScheduleShadow {
		expired, err := l.store.ExpiredLaneLeases(ctx, workdirs)
		if err != nil {
			return res, err
		}
		for _, t := range expired {
			res.WouldReclaim++
			addShadow("would_reclaim", t, "lease expired", "")
		}
	} else {
		reclaims, err := l.store.ReclaimLaneLeasesIn(ctx, workdirs, opts.BackoffBase, opts.BackoffMax)
		if err != nil {
			return res, err
		}
		for _, r := range reclaims {
			if r.Action == "failed" {
				res.ReclaimFailed++
			} else {
				res.Reclaimed++
			}
		}
	}

	// 2. Adopt eligible legacy mirror rows one by one. Adoption is one-way and
	// preserves the row identity; the ready gate is checked before any write.
	adoptLimit := opts.Batch
	if mode == ScheduleShadow {
		if res.CutoverReady && opts.AdoptMirrors {
			for i, t := range mirrors {
				if adoptLimit > 0 && i >= adoptLimit {
					break
				}
				res.WouldAdopt++
				addShadow("would_adopt", t, "mirror eligible for native authority", "")
			}
		}
	} else if res.CutoverReady && opts.AdoptMirrors {
		for i, t := range mirrors {
			if adoptLimit > 0 && i >= adoptLimit {
				break
			}
			_, ok, err := l.store.AdoptLaneMirror(ctx, t.TicketID)
			if err != nil {
				res.Errors = append(res.Errors, "adopt "+t.TicketID+": "+err.Error())
				continue
			}
			if ok {
				res.Adopted++
			}
		}
	}

	// 3. Claim. ClaimLaneIn is the same atomic statement used by the merge
	// queue module; this scheduler adds only the project filter and the gate.
	claimLimit := opts.Batch
	if mode == ScheduleShadow {
		claimable, err := l.store.ListClaimableLaneTickets(ctx, claimLimit, workdirs)
		if err != nil {
			return res, err
		}
		seen := map[string]bool{}
		for _, t := range claimable {
			seen[t.TicketID] = true
			res.WouldClaim++
			addShadow("would_claim", t, "queued and eligible", "")
		}
		if res.CutoverReady && opts.AdoptMirrors {
			for i, t := range mirrors {
				if claimLimit > 0 && i >= claimLimit {
					break
				}
				if seen[t.TicketID] {
					continue
				}
				res.WouldClaim++
				addShadow("would_claim", t, "mirror would be adopted then claimed", "")
			}
		}
	} else if res.CutoverReady {
		for claimLimit == 0 || res.Claimed < claimLimit {
			_, err := l.store.ClaimLaneIn(ctx, opts.OwnerID, opts.LeaseTTL, workdirs)
			if errors.Is(err, bridgedb.ErrNoTicket) {
				break
			}
			if errors.Is(err, bridgedb.ErrConflict) {
				continue
			}
			if err != nil {
				return res, err
			}
			res.Claimed++
		}
	}

	// 4. Observe the dispatch ledger and move claimed tickets forward. A
	// started/accepted event marks dispatched; a receipt/turn_end/settled event
	// completes; abandoned/unknown fails. No prompt or token is copied.
	native, err := l.store.NativeLaneTickets(ctx, []string{"granted", "dispatched"}, workdirs, 0)
	if err != nil {
		return res, err
	}
	for _, t := range native {
		row, ok := dispatchByID[t.DispatchID]
		if !ok || row.State == "" {
			continue
		}
		terminal := row.State == lanequeue.StateCompleted ||
			row.State == lanequeue.StateCancelled || row.State == lanequeue.StateUnknown
		if mode == ScheduleShadow {
			if t.State == "granted" {
				res.WouldDispatch++
				addShadow("would_dispatch", t, "dispatch ledger state "+row.State, row.Backend)
			}
			if terminal {
				res.WouldComplete++
				addShadow("would_complete", t, "dispatch ledger terminal "+row.State, row.Backend)
			}
			continue
		}
		if t.State == "granted" {
			if err := l.store.MarkLaneDispatchedOwned(ctx, t.TicketID, opts.OwnerID, t.Epoch, row.Backend, row.ExternalID); err != nil {
				if !errors.Is(err, bridgedb.ErrConflict) {
					res.Errors = append(res.Errors, "dispatch "+t.TicketID+": "+err.Error())
				}
				continue
			}
			res.Dispatched++
			t.State = "dispatched"
		}
		if t.State != "dispatched" || !terminal {
			continue
		}
		state, lastErr := "completed", ""
		switch row.State {
		case lanequeue.StateCancelled:
			state, lastErr = "failed", "dispatch abandoned"
		case lanequeue.StateUnknown:
			state, lastErr = "failed", "dispatch unknown"
		}
		if err := l.store.CompleteLaneOwned(ctx, t.TicketID, opts.OwnerID, t.Epoch, state, lastErr); err != nil {
			if !errors.Is(err, bridgedb.ErrConflict) {
				res.Errors = append(res.Errors, "complete "+t.TicketID+": "+err.Error())
			}
			continue
		}
		if state == "completed" {
			res.Completed++
		} else {
			res.Failed++
		}
	}

	if mode == ScheduleShadow && len(shadow) > 0 {
		if err := appendShadowLedger(opts.ShadowLedger, shadow); err != nil {
			return res, err
		}
	}
	return res, nil
}

func filterTicketWorkdirs(in []bridgedb.LaneTicket, workdirs []string) []bridgedb.LaneTicket {
	if len(workdirs) == 0 {
		return in
	}
	allowed := make(map[string]bool, len(workdirs))
	for _, d := range workdirs {
		allowed[d] = true
	}
	out := make([]bridgedb.LaneTicket, 0, len(in))
	for _, t := range in {
		if allowed[t.WorkingDir] {
			out = append(out, t)
		}
	}
	return out
}

func appendShadowLedger(path string, entries []shadowEntry) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("lanelledger: create shadow ledger dir: %w", err)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return fmt.Errorf("lanelledger: open shadow ledger: %w", err)
	}
	defer f.Close()
	enc := json.NewEncoder(f)
	for _, e := range entries {
		if err := enc.Encode(e); err != nil {
			return fmt.Errorf("lanelledger: append shadow ledger: %w", err)
		}
	}
	return nil
}
