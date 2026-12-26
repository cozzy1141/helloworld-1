package bridgedb

import (
	"context"
	"os"
)

// K-K transition shadow wiring: every legacy state UPDATE in
// task_tracking.go is judged by Transition() in forced shadow mode
// after its transaction commits. Shadow aggregates divergences into
// transition_rejections and (K-V) writes one attributable
// transition_rejected_sample row per task+reason_code per hour so
// the S1-2 sample collector can name diverging tasks; it never
// mutates tasks and never blocks or fails the main flow. Enforce is
// NOT wired here: the main session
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
// shadow has no side effects beyond aggregated divergence rows and
// the capped per-task sample row).
//
// Divergence classification (K-M): legacy writers carry no evidence
// fields at any call site (TransitionTask/ClaimTask/... take only
// owner/token/epoch/reason), so two rejection classes fire on every
// real legacy run and would consume the shadow>=20 / P0-divergence=0
// enforce gate: ->merged without tree_hash/gate_tree_hash (legacy
// chain goes settled->merged directly, skipping merging) and
// table-legal ->done without done-gate verdict/layers/head. Those
// aggregate as shadow_divergence_known_legacy; everything else stays
// shadow_divergence (true divergence). Classification only picks the
// reason_code (aggregate and K-V sample row alike; known_legacy
// samples carry payload shadow_red=false so they never read as true
// reds): guard verdicts, main flow, and enforce semantics are
// untouched (enforce still rejects both classes).

const (
	shadowDivergenceReason  = "shadow_divergence"
	shadowKnownLegacyReason = "shadow_divergence_known_legacy"
)

// shadowReasonCode classifies a shadow rejection. fields is the
// evidence map handed to Transition (nil from legacy wiring today):
// known-legacy requires the evidence to be absent, so supplied-but-
// wrong evidence (WARN verdict, mismatched tree_hash, partial
// done-gate fields) stays a true divergence once Fields wiring lands.
func shadowReasonCode(from, to string, fields map[string]string) string {
	switch to {
	case "merged":
		// merging->merged is table-legal and rejects only on missing
		// tree_hash; settled/evaluating->merged is the legacy
		// adjacent shortcut past merging with the same missing
		// evidence. Other froms (queued/running/...) are illegal in
		// both machines: true divergence.
		if (from == "settled" || from == "evaluating" || from == "merging") &&
			(fields["tree_hash"] == "" || fields["gate_tree_hash"] == "") {
			return shadowKnownLegacyReason
		}
	case "done":
		// Table-legal ->done (settled/evaluating/canary) rejects only
		// on missing done-gate evidence; table-illegal ->done
		// (queued/running/...) stays true divergence.
		if transitionGuards[from]["done"] &&
			fields["verdict"] == "" && fields["layers"] == "" && fields["head"] == "" {
			return shadowKnownLegacyReason
		}
	}
	return shadowDivergenceReason
}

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
		TaskID:     taskID,
		FromState:  from,
		ToState:    toState,
		Actor:      actor,
		ReasonCode: shadowReasonCode(from, toState, nil),
		// K-V: not AggregateOnly — divergence also writes the capped
		// per-task sample row (<=1 per task+reason/hour) for S1-2
		// attribution; aggregate counting unchanged. The classified
		// reason_code flows into both, no double write.
		Mode: TransitionShadow, // forced: never enforce from legacy writers
	})
	if err != nil {
		s.recordRejectionSample(ctx, taskID, from, toState, actor, "shadow_error", false)
		return res, true
	}
	return res, true
}
