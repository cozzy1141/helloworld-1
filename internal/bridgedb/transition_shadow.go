package bridgedb

import (
	"context"
	"os"
)

// K-K transition shadow wiring: every legacy state UPDATE in
// task_tracking.go is judged by Transition() in forced shadow mode
// after its transaction commits. Shadow only aggregates divergences
// into transition_rejections; it never mutates tasks and never blocks
// or fails the main flow. Enforce is NOT wired here: the main session
// flips TRANSITION_MODE only after shadow covers >=20 real tasks with
// P0 divergence=0, and even then this helper keeps forcing shadow so
// legacy writers cannot double-apply a transition.
//
// Why post-commit: Store runs one write connection
// (SetMaxOpenConns(1)), so calling Transition (which uses s.db) inside
// WithTx would deadlock on the connection the tx holds. Call sites
// therefore queue a shadowTransitionCheck inside the tx and run it
// only after WithTx returns nil; a rolled-back tx discards its checks,
// matching "the transition never happened".
//
// Why explicit fromState: after commit the row already holds the new
// state, so Transition's own from-resolution would judge to->to.
// Callers pass the pre-update legacy state; if the kernel phase is
// set it wins, mirroring Transition's phase-over-state rule (legacy
// UPDATEs never touch phase, so phase still holds the kernel truth).
//
// TRANSITION_SHADOW=off disables judging entirely (default on;
// shadow has no side effects beyond aggregated divergence rows).

type shadowTransitionCheck struct {
	taskID string
	from   string
	to     string
	actor  string
}

func queueShadowTransition(pending *[]shadowTransitionCheck, taskID, from, to, actor string) {
	if pending == nil {
		return
	}
	*pending = append(*pending, shadowTransitionCheck{taskID: taskID, from: from, to: to, actor: actor})
}

// runShadowTransitionChecks runs queued checks after commit. Results
// and errors are deliberately discarded: shadow must never affect the
// caller's outcome.
func (s *Store) runShadowTransitionChecks(ctx context.Context, pending []shadowTransitionCheck) {
	for _, c := range pending {
		_, _ = shadowCheckTransition(ctx, s, c.taskID, c.from, c.to, c.actor)
	}
}

// shadowCheckTransition judges one already-applied legacy transition
// through Transition() in forced shadow mode. The bool reports
// whether judging ran (false when TRANSITION_SHADOW=off). Any error
// is aggregated as a shadow_error rejection and swallowed.
func shadowCheckTransition(ctx context.Context, s *Store, taskID, fromState, toState, actor string) (TransitionResult, bool) {
	if os.Getenv("TRANSITION_SHADOW") == "off" {
		return TransitionResult{}, false
	}
	from := fromState
	var phase string
	if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(phase,'') FROM tasks WHERE task_id=?`, taskID).Scan(&phase); err == nil && phase != "" {
		from = phase
	}
	res, err := s.Transition(ctx, TransitionRequest{
		TaskID:        taskID,
		FromState:     from,
		ToState:       toState,
		Actor:         actor,
		ReasonCode:    "shadow_divergence",
		AggregateOnly: true,             // divergence truth is the aggregate; keep task_events clean
		Mode:          TransitionShadow, // forced: never enforce from legacy writers
	})
	if err != nil {
		s.recordRejectionSample(ctx, taskID, from, toState, actor, "shadow_error", false)
		return res, true
	}
	return res, true
}
