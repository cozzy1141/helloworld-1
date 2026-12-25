package lanelledger

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/lanequeue"
)

// disposition_exec.go: execution layer replayed onto the guard2/beta
// base (split held_red successor). Judge (disposition_split.go) enters
// directly; this layer was absent from the base, so it is grafted as
// its own file instead of overwriting reconcile.go (which carries the
// spawn-guard/streak/classify semantics). Split double tickets are
// successor tickets, not new spawn samples: guard streak counting keys
// on lane terminal state, and the original lane transitions once, so
// split legs do not double-count in the zero-cancelled streak.

// dispositionAbandonDispatchID is the successor ticket's idempotency key.
// Lane ids may reach 128 bytes, so an over-long key falls back to the
// first 16 hex chars of the lane id's sha256 (still deterministic).
// dispositionAbandonDispatchID is the successor ticket's idempotency key.
// Lane ids may reach 128 bytes, so an over-long key falls back to the
// first 16 hex chars of the lane id's sha256 (still deterministic).
func dispositionAbandonDispatchID(laneID string) string {
	id := "disposition-abandon:" + laneID
	if len(id) <= 128 {
		return id
	}
	sum := sha256.Sum256([]byte(laneID))
	return "disposition-abandon:" + hex.EncodeToString(sum[:])[:16]
}

// dispositionAbandonEnabled gates abandon execution. Landing is not
// enabling: BRIDGE_DISPOSITION_ABANDON defaults off and only an explicit
// =on (or 1/true/yes) turns execution on.
func dispositionAbandonEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_DISPOSITION_ABANDON"))) {
	case "on", "1", "true", "yes":
		return true
	default:
		return false
	}
}

type dispositionOutcome struct {
	executed   bool
	requeued   bool
	skipped    bool
	skipReason string
}

// executeDisposition really executes a persisted disposition, minimal
// slice: abandon only. resume/split_race record a visible
// not_implemented skipped row and never pretend to execute or enqueue.
//
// Abandon is decoupled from disposition persistence: the disposition
// lands at StallAfter, but execution waits for stopped >= ZombieAfter
// (a long tool call must not be killed); before that it neither
// executes nor writes a skipped row. Execution order is successor
// first, terminal transition second, so a crash between them self-heals
// on the next pass instead of losing the successor forever. It does
// not cancel the underlying session process: a revived zombie and its
// successor can briefly double-run (see report).
func (l *Ledger) executeDisposition(ctx context.Context, lane Lane, class, action, reason string, stoppedMS int64, zombieAfter time.Duration, nowMS int64) (dispositionOutcome, error) {
	fresh, err := l.Get(ctx, lane.LaneID)
	if err != nil {
		return dispositionOutcome{}, err
	}
	lane = fresh
	if evidenceString(lane.Evidence, "disposition_executed") != "" {
		return dispositionOutcome{executed: action == "resume"}, nil // already executed: idempotent (resume row stays executed)
	}
	if action == "resume" {
		return l.executeDispositionResume(ctx, lane, class, reason, nowMS)
	}
	if action == "split_race" {
		return l.executeDispositionSplit(ctx, lane, class, reason, stoppedMS, zombieAfter, nowMS)
	}
	if action != "abandon" {
		return l.recordDispositionSkipped(ctx, lane, class, action, "not_implemented", nowMS)
	}
	if zombieAfter <= 0 {
		zombieAfter = lanequeue.DefaultSettleZombieAfter
	}
	if stoppedMS < zombieAfter.Milliseconds() {
		return dispositionOutcome{}, nil // persisted only; not a zombie yet
	}
	if !dispositionAbandonEnabled() {
		return l.recordDispositionSkipped(ctx, lane, class, action, "kill_switch_off:BRIDGE_DISPOSITION_ABANDON", nowMS)
	}
	promptRef := l.lanePromptRef(ctx, lane)
	if promptRef == "" {
		// An empty prompt_ref ticket is a poison ticket (sink 400):
		// do not enqueue, do not move to terminal, retry next pass.
		return l.recordDispositionSkipped(ctx, lane, class, action, "prompt_ref_missing", nowMS)
	}
	if strings.TrimSpace(lane.Folder) == "" {
		return l.recordDispositionSkipped(ctx, lane, class, action, "folder_missing", nowMS)
	}
	dispatchID := dispositionAbandonDispatchID(lane.LaneID)
	requeued, ticketID, err := l.requeueSuccessorOnce(ctx, lane, reason, nowMS, successorRequeue{
		dispatchID: dispatchID, evidenceKey: "disposition_requeue",
		payloadReason: "disposition_abandon", class: class, disposition: "abandon",
		eventReason: "disposition abandon -> successor requeued",
	})
	if err != nil {
		return dispositionOutcome{}, err
	}
	fromState := lane.State
	if CanonicalState(lane.State) != StateAbandoned {
		if _, err := l.Register(ctx, RegisterInput{
			LaneID: lane.LaneID, State: StateAbandoned, UpdatedAt: nowMS,
		}); err != nil {
			return dispositionOutcome{}, err
		}
	}
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"disposition_executed": dispatchID, "disposition_execution": "executed",
			"disposition_execution_action": "abandon", "disposition_execution_reason": "",
			"disposition_skipped": "", "disposition_executed_at_ms": nowMS,
			"disposition_successor_ticket_id": ticketID, "disposition_successor_prompt_ref": promptRef,
		})
		return nil
	}); err != nil {
		return dispositionOutcome{}, err
	}
	if _, err := l.AppendLaneEvent(ctx, LaneEvent{
		LaneID: lane.LaneID, Kind: "disposition_executed", FromState: fromState, ToState: StateAbandoned,
		Source: "reconciler", ExternalID: lane.ExternalID,
		Reason: "disposition abandon executed: " + class + " -> abandoned + successor requeued",
		Payload: map[string]any{
			"action": "abandon", "disposition": "abandon", "class": class, "executed": true,
			"dispatch_id": dispatchID, "ticket_id": ticketID, "prompt_ref": promptRef,
			"disposition_executed_at_ms": nowMS,
		},
		CreatedAt: nowMS,
	}); err != nil {
		return dispositionOutcome{}, err
	}
	return dispositionOutcome{executed: true, requeued: requeued}, nil
}

// recordDispositionSkipped writes the visible skipped row (evidence
// marker + disposition_skipped event) exactly once per action+reason;
// later passes report skipped in the row without duplicating the event.
// The marker never blocks a retry once the skip cause clears.
func (l *Ledger) recordDispositionSkipped(ctx context.Context, lane Lane, class, action, skipReason string, nowMS int64) (dispositionOutcome, error) {
	out := dispositionOutcome{skipped: true, skipReason: skipReason}
	marker := action + ":" + skipReason
	if evidenceString(lane.Evidence, "disposition_skipped") == marker {
		return out, nil
	}
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"disposition_execution": "skipped", "disposition_execution_action": action,
			"disposition_execution_reason": skipReason, "disposition_skipped": marker,
			"disposition_skipped_at_ms": nowMS,
		})
		return nil
	}); err != nil {
		return dispositionOutcome{}, err
	}
	if _, err := l.AppendLaneEvent(ctx, LaneEvent{
		LaneID: lane.LaneID, Kind: "disposition_skipped", FromState: lane.State, ToState: lane.State,
		Source: "reconciler", ExternalID: lane.ExternalID,
		Reason: "disposition " + action + " skipped: " + skipReason,
		Payload: map[string]any{
			"action": action, "disposition": action, "class": class, "executed": false,
			"reason": skipReason, "skip_reason": skipReason, "disposition_skipped_at_ms": nowMS,
		},
		CreatedAt: nowMS,
	}); err != nil {
		return dispositionOutcome{}, err
	}
	return out, nil
}

// successorRequeue parameterizes the one successor-enqueue path shared by
// spawn-cancelled requeue and disposition-abandon execution.
type successorRequeue struct {
	dispatchID    string
	evidenceKey   string
	payloadReason string
	class         string
	disposition   string
	eventReason   string
}

// requeueSuccessorOnce enqueues a successor ticket exactly once. The
// deterministic dispatch_id makes the enqueue idempotent across crashes,
// and the lane evidence marker prevents the old lane from being requeued
// again after the downstream dispatcher consumes the ticket. Callers own
// their kill-switch / prompt_ref / folder gates before calling.
func (l *Ledger) requeueSuccessorOnce(ctx context.Context, lane Lane, reason string, nowMS int64, spec successorRequeue) (bool, string, error) {
	if evidenceString(lane.Evidence, spec.evidenceKey) != "" {
		return false, evidenceString(lane.Evidence, spec.evidenceKey+"_ticket_id"), nil
	}
	promptRef := l.lanePromptRef(ctx, lane)
	payloadMap := map[string]any{
		"reason": spec.payloadReason, "class": spec.class, "detail": reason,
		"lane_id": lane.LaneID, "prompt_ref": promptRef,
	}
	if spec.disposition != "" {
		payloadMap["disposition"] = spec.disposition
	}
	payload, _ := json.Marshal(payloadMap)
	ticket, dedup, err := l.store.EnqueueLane(ctx, bridgedb.LaneEnqueueInput{
		DispatchID: spec.dispatchID, LaneID: lane.LaneID, AgentType: "lane",
		WorkingDir: lane.Folder, PromptRef: promptRef,
		PayloadJSON: string(payload), MaxAttempts: 5,
	})
	if err != nil {
		return false, "", err
	}
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			spec.evidenceKey: spec.dispatchID, spec.evidenceKey + "_ticket_id": ticket.TicketID,
			spec.evidenceKey + "_at_ms": nowMS,
		})
		return nil
	}); err != nil {
		return false, "", err
	}
	eventPayload := map[string]any{
		"class": spec.class, "dispatch_id": spec.dispatchID, "ticket_id": ticket.TicketID,
		"dedup": dedup, "requeued_at_ms": nowMS,
	}
	if spec.disposition != "" {
		eventPayload["disposition"] = spec.disposition
	}
	if _, err := l.AppendLaneEvent(ctx, LaneEvent{
		LaneID: lane.LaneID, Kind: "requeue", FromState: lane.State, ToState: lane.State,
		Source: "reconciler", ExternalID: lane.ExternalID,
		Reason: spec.eventReason, Payload: eventPayload, CreatedAt: nowMS,
	}); err != nil {
		return false, "", err
	}
	return !dedup, ticket.TicketID, nil
}
