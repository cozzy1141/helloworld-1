package bridgedb

import (
	"context"
	"os"
)

// K-N intake shadow wiring (Kernel-0): CreateTask is judged by the
// gates_lite intake schema (ValidateIntakeGate) after its transaction
// commits. Shadow only aggregates missing hard fields into
// transition_rejections; it never blocks creation, never mutates the
// tasks row, and writes no sampled task_events (aggregate-only, same
// lesson as K-K transition shadow). Enforce is NOT wired here.
//
// Why post-commit: Store runs one write connection
// (SetMaxOpenConns(1)); recordRejectionSample uses s.db, so judging
// inside WithTx would deadlock on the connection the tx holds. A
// rolled-back create (e.g. duplicate task_id) is not judged: the task
// never entered intake.
//
// Known vs UNKNOWN fields: TaskCreate carries only three intake hard
// fields — Owner (claim_owner, per B1 field reuse), DeadlineAt
// (sla_deadline_at) and Repo. Every other IntakeGateInput field is
// UNKNOWN at this entry: TaskCreate has no slot for it and the B1
// columns (topology, rubric_ref, ...) are not written by the
// CreateTask INSERT, so they are NULL, not evidence of absence.
// UNKNOWN-field reason codes are filtered out — never counted as
// missing, never papered over with fabricated defaults. Wiring those
// fields into TaskCreate/INSERT is the enforce prerequisite; until
// then this shadow quantifies only owner/deadline/repo completeness.
//
// INTAKE_SHADOW=off disables judging entirely (default on, mirroring
// TRANSITION_SHADOW; shadow has no side effects beyond aggregated
// rows). The aggregate actor is the stable class "intake_shadow",
// never the owner value, so the aggregate key space stays bounded.

// IntakeShadowUnknownFields lists the IntakeGateInput fields that
// CreateTask cannot supply. They stay UNKNOWN (unjudged) in shadow.
var IntakeShadowUnknownFields = []string{
	"Topology", "FactClass", "WrittenReason",
	"FailFirstRef", "RubricRef", "RubricHash",
	"GuardrailClass", "GuardrailRefs", "SuccessorTrigger",
	"Project", "Class", "MemClass", "MemBudgetMB",
	"DeliveryRequired", "PriorDeliveryRequired", "DeliveryDeclaredPhase",
}

// intakeShadowKnownCodes are the ValidateIntakeGate reason codes for
// fields CreateTask actually carries. All other codes belong to
// UNKNOWN fields and are dropped, not aggregated.
var intakeShadowKnownCodes = map[string]bool{
	"missing_owner":    true,
	"missing_deadline": true,
	"deadline_expired": true,
	"missing_repo":     true,
}

// shadowCheckIntake judges one just-created task. It returns the
// known-field violation codes (nil when complete or disabled). Any
// aggregate-write error is swallowed by recordRejectionSample; the
// caller's outcome is never affected.
func (s *Store) shadowCheckIntake(ctx context.Context, in TaskCreate) []string {
	if os.Getenv("INTAKE_SHADOW") == "off" {
		return nil
	}
	codes := ValidateIntakeGate(IntakeGateInput{
		Owner:      in.ClaimOwner,
		DeadlineAt: in.SLADeadlineAt,
		Now:        s.nowMS(),
		Repo:       in.Repo,
		// All other fields UNKNOWN at this entry: left zero and
		// their codes filtered below, never defaulted.
	})
	var known []string
	for _, c := range codes {
		if intakeShadowKnownCodes[c] {
			known = append(known, c)
		}
	}
	if len(known) > 0 {
		s.recordRejectionSample(ctx, in.TaskID, "candidate", in.State,
			"intake_shadow", "intake_shadow_missing_fields", false)
	}
	return known
}
