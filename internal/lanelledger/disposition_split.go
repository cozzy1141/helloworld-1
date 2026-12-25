package lanelledger

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/lanequeue"
)

// SplitJudgeInput is the pure disposition split_race judge input.
type SplitJudgeInput struct {
	Action    string
	StoppedMS int64
	ZombieMS  int64
	Enabled   bool
	PromptRef string
	Folder    string
}

// JudgeDispositionSplit returns "execute", "wait" (not zombie yet, no
// skipped row), or the visible skip reason. Landing is not enabling:
// execution requires BRIDGE_DISPOSITION_SPLIT=on.
func JudgeDispositionSplit(in SplitJudgeInput) string {
	if in.Action != "split_race" {
		return "not_implemented"
	}
	zombie := in.ZombieMS
	if zombie <= 0 {
		zombie = lanequeue.DefaultSettleZombieAfter.Milliseconds()
	}
	if !in.Enabled {
		return "kill_switch_off:BRIDGE_DISPOSITION_SPLIT"
	}
	if in.StoppedMS < zombie {
		return "wait"
	}
	if strings.TrimSpace(in.PromptRef) == "" {
		return "prompt_ref_missing"
	}
	if strings.TrimSpace(in.Folder) == "" {
		return "folder_missing"
	}
	return "execute"
}

func dispositionSplitEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_DISPOSITION_SPLIT"))) {
	case "on", "1", "true", "yes":
		return true
	default:
		return false
	}
}

func dispositionSplitDispatchID(laneID, leg string) string {
	id := "disposition-split:" + leg + ":" + laneID
	if len(id) <= 128 {
		return id
	}
	sum := sha256.Sum256([]byte(laneID))
	return "disposition-split:" + leg + ":" + hex.EncodeToString(sum[:])[:16]
}

// executeDispositionSplit races two successor tickets (legs a/b) for a
// repetition-loop session, then moves the original to abandoned.
// Tickets first, terminal second: a crash self-heals next pass and
// deterministic dispatch ids keep each leg exactly once. First leg to
// settle wins downstream; the loser is a duplicate-work cost, bounded
// at two legs.
func (l *Ledger) executeDispositionSplit(ctx context.Context, lane Lane, class, reason string, stoppedMS int64, zombieAfter time.Duration, nowMS int64) (dispositionOutcome, error) {
	promptRef := l.lanePromptRef(ctx, lane)
	verdict := JudgeDispositionSplit(SplitJudgeInput{
		Action: "split_race", StoppedMS: stoppedMS,
		ZombieMS: zombieAfter.Milliseconds(), Enabled: dispositionSplitEnabled(),
		PromptRef: promptRef, Folder: lane.Folder,
	})
	switch verdict {
	case "wait":
		return dispositionOutcome{}, nil
	case "execute":
	default:
		return l.recordDispositionSkipped(ctx, lane, class, "split_race", verdict, nowMS)
	}
	requeued := false
	ticketIDs := []string{}
	for _, leg := range []string{"a", "b"} {
		rq, ticketID, err := l.requeueSuccessorOnce(ctx, lane, reason, nowMS, successorRequeue{
			dispatchID:    dispositionSplitDispatchID(lane.LaneID, leg),
			evidenceKey:   "disposition_split_requeue_" + leg,
			payloadReason: "disposition_split_race", class: class, disposition: "split_race",
			eventReason: "disposition split_race leg " + leg + " -> successor requeued",
		})
		if err != nil {
			return dispositionOutcome{}, err
		}
		requeued = requeued || rq
		ticketIDs = append(ticketIDs, ticketID)
	}
	fromState := lane.State
	if CanonicalState(lane.State) != StateAbandoned {
		if _, err := l.Register(ctx, RegisterInput{
			LaneID: lane.LaneID, State: StateAbandoned, UpdatedAt: nowMS,
		}); err != nil {
			return dispositionOutcome{}, err
		}
	}
	dispatchID := dispositionSplitDispatchID(lane.LaneID, "a")
	if _, err := l.touchLane(ctx, lane.LaneID, func(x *Lane) error {
		x.Evidence = mergeMap(x.Evidence, map[string]any{
			"disposition_executed": dispatchID, "disposition_execution": "executed",
			"disposition_execution_action": "split_race", "disposition_execution_reason": "",
			"disposition_skipped": "", "disposition_executed_at_ms": nowMS,
			"disposition_split_ticket_ids":    strings.Join(ticketIDs, ","),
			"disposition_successor_prompt_ref": promptRef,
		})
		return nil
	}); err != nil {
		return dispositionOutcome{}, err
	}
	if _, err := l.AppendLaneEvent(ctx, LaneEvent{
		LaneID: lane.LaneID, Kind: "disposition_executed", FromState: fromState, ToState: StateAbandoned,
		Source: "reconciler", ExternalID: lane.ExternalID,
		Reason: "disposition split_race executed: " + class + " -> abandoned + 2 race successors requeued",
		Payload: map[string]any{
			"action": "split_race", "disposition": "split_race", "class": class, "executed": true,
			"ticket_ids": strings.Join(ticketIDs, ","), "prompt_ref": promptRef,
			"disposition_executed_at_ms": nowMS,
		},
		CreatedAt: nowMS,
	}); err != nil {
		return dispositionOutcome{}, err
	}
	return dispositionOutcome{executed: true, requeued: requeued}, nil
}
