package lanelledger

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
)

// disposition_resume.go: resume judge + execution replayed onto the
// split2/guard base (resume held-risk successor, mirroring split2).
// Judge enters directly as its own file; wiring grafts into
// disposition_exec.go executeDisposition dispatch instead of
// overwriting reconcile.go (guard/streak/classify semantics).
// Resume successor ticket is not a new spawn sample and the original
// session stays non-terminal, so zero-cancelled streak is not
// double-counted.

// dispositionResumeEnabled gates resume execution, same landing!=enabling
// rule: BRIDGE_DISPOSITION_RESUME defaults off.
func dispositionResumeEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_DISPOSITION_RESUME"))) {
	case "on", "1", "true", "yes":
		return true
	default:
		return false
	}
}

// judgeDispositionResume is the resume verdict. Codeg has no channel to
// inject a continuation prompt into an existing external session, so
// resume executes as exactly one successor ticket carrying the original
// prompt_ref (checkpoint-first continuation), never pretending the old
// session was continued in place and never moving it to terminal.
func judgeDispositionResume(lane Lane, promptRef string, enabled bool) string {
	if !enabled {
		return "kill_switch_off:BRIDGE_DISPOSITION_RESUME"
	}
	if strings.TrimSpace(lane.ExternalID) == "" {
		return "external_missing"
	}
	if strings.TrimSpace(promptRef) == "" {
		return "prompt_ref_missing"
	}
	if strings.TrimSpace(lane.Folder) == "" {
		return "folder_missing"
	}
	return "execute"
}

func dispositionResumeDispatchID(laneID string) string {
	id := "disposition-resume:" + laneID
	if len(id) <= 128 {
		return id
	}
	sum := sha256.Sum256([]byte(laneID))
	return "disposition-resume:" + hex.EncodeToString(sum[:])[:16]
}

// executeDispositionResume enqueues exactly one resume successor ticket
// (idempotent dispatch id) and marks executed; the original session is
// left non-terminal. Skip causes stay visible and retryable.
func (l *Ledger) executeDispositionResume(ctx context.Context, lane Lane, class, reason string, nowMS int64) (dispositionOutcome, error) {
	promptRef := l.lanePromptRef(ctx, lane)
	if verdict := judgeDispositionResume(lane, promptRef, dispositionResumeEnabled()); verdict != "execute" {
		return l.recordDispositionSkipped(ctx, lane, class, "resume", verdict, nowMS)
	}
	dispatchID := dispositionResumeDispatchID(lane.LaneID)
	requeued, ticketID, err := l.requeueSuccessorOnce(ctx, lane, reason, nowMS, successorRequeue{
		dispatchID: dispatchID, evidenceKey: "disposition_resume_requeue",
		payloadReason: "disposition_resume", class: class, disposition: "resume",
		eventReason: "disposition resume -> successor requeued (checkpoint-first)",
	})
	if err != nil {
		return dispositionOutcome{}, err
	}
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"disposition_executed": dispatchID, "disposition_execution": "executed",
			"disposition_execution_action": "resume", "disposition_execution_reason": "",
			"disposition_skipped": "", "disposition_executed_at_ms": nowMS,
			"disposition_successor_ticket_id": ticketID, "disposition_successor_prompt_ref": promptRef,
			"disposition_resume_of_external": lane.ExternalID,
		})
		return nil
	}); err != nil {
		return dispositionOutcome{}, err
	}
	if _, err := l.AppendLaneEvent(ctx, LaneEvent{
		LaneID: lane.LaneID, Kind: "disposition_executed", FromState: lane.State, ToState: lane.State,
		Source: "reconciler", ExternalID: lane.ExternalID,
		Reason: "disposition resume executed: " + class + " -> successor requeued, original non-terminal",
		Payload: map[string]any{
			"action": "resume", "disposition": "resume", "class": class, "executed": true,
			"dispatch_id": dispatchID, "ticket_id": ticketID, "prompt_ref": promptRef,
			"resume_of_external": lane.ExternalID, "disposition_executed_at_ms": nowMS,
		},
		CreatedAt: nowMS,
	}); err != nil {
		return dispositionOutcome{}, err
	}
	return dispositionOutcome{executed: true, requeued: requeued}, nil
}
