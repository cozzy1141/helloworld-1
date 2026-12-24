package bridgedb

import "fmt"

// K-P loop true-row verifier: post-deploy machine judgement over the
// shadow aggregates, replacing eyeballing logs. Pure functions only —
// callers query production rows/counts and feed them in; nothing here
// touches the DB, flags, or the main flow.
//
// Naming is aligned with the writers, not invented here:
//   - transition_rejections aggregate + reason_code
//     shadow_divergence / shadow_divergence_known_legacy
//     (transition_shadow.go shadowDivergenceReason /
//     shadowKnownLegacyReason, aggregated by transition.go
//     recordRejectionSample);
//   - reason_code intake_shadow_missing_fields (intake_shadow.go);
//   - task_events sampled rows kind=transition_rejected_sample with
//     the same reason_code (transition.go).
//
// Verdict rules (acceptance v1: UNKNOWN never passes, missing != 0):
//   - migration not applied / not reported, any count missing
//     (nil pointer), healthy not reported, a negative count, or a
//     reason_code breakdown exceeding the transition_rejections
//     total (query windows disagree) => UNKNOWN;
//   - true shadow_divergence > 0 => FAIL (known_legacy is excluded:
//     it is the classified legacy-evidence absence, see
//     shadowReasonCode, and must not consume the enforce gate);
//   - healthy=false => FAIL;
//   - otherwise PASS. intake_shadow_missing_fields > 0 alone is
//     shadow quantification of owner/deadline/repo completeness,
//     not a FAIL.
//
// Precedence UNKNOWN > FAIL > PASS: the migration/missing gate is
// judged first, so a verdict is never pronounced on absent data.
// FAIL conditions observed alongside are still listed in Reasons so
// they are not masked by the UNKNOWN.

type LoopTrueRowVerdict string

const (
	LoopTrueRowPass    LoopTrueRowVerdict = "PASS"
	LoopTrueRowFail    LoopTrueRowVerdict = "FAIL"
	LoopTrueRowUnknown LoopTrueRowVerdict = "UNKNOWN"
)

// intakeShadowMissingFieldsReason mirrors the aggregate reason_code
// written by shadowCheckIntake in intake_shadow.go.
const intakeShadowMissingFieldsReason = "intake_shadow_missing_fields"

// LoopTrueRowInput is one post-deploy observation. Every field is a
// pointer so missing (query not run / column absent) is distinct
// from a measured 0/false.
type LoopTrueRowInput struct {
	MigrationApplied            *bool
	Healthy                     *bool
	TransitionRejections        *int64 // SUM(count) over transition_rejections
	ShadowDivergence            *int64 // reason_code=shadow_divergence
	ShadowDivergenceKnownLegacy *int64 // reason_code=shadow_divergence_known_legacy
	IntakeShadowMissingFields   *int64 // reason_code=intake_shadow_missing_fields
}

type LoopTrueRowResult struct {
	Verdict LoopTrueRowVerdict `json:"verdict"`
	Reasons []string           `json:"reasons"` // one per input item, stable order
}

// VerifyLoopTrueRow judges one observation. Reasons always carries
// six per-item entries (migration, four counts, healthy) plus any
// inconsistency note, whatever the verdict.
func VerifyLoopTrueRow(in LoopTrueRowInput) LoopTrueRowResult {
	unknown, fail := false, false
	reasons := make([]string, 0, 7)

	switch {
	case in.MigrationApplied == nil:
		unknown = true
		reasons = append(reasons, "migration_applied=missing (missing != applied)")
	case !*in.MigrationApplied:
		unknown = true
		reasons = append(reasons, "migration_applied=false (true rows not yet meaningful)")
	default:
		reasons = append(reasons, "migration_applied=true")
	}

	count := func(name string, v *int64, note string) {
		switch {
		case v == nil:
			unknown = true
			reasons = append(reasons, name+"=missing (missing != 0)")
		case *v < 0:
			unknown = true
			reasons = append(reasons, fmt.Sprintf("%s=%d (negative count, invalid observation)", name, *v))
		default:
			reasons = append(reasons, fmt.Sprintf("%s=%d%s", name, *v, note))
		}
	}
	count("transition_rejections", in.TransitionRejections,
		" (aggregate total; judged via reason_code breakdown)")
	if in.ShadowDivergence != nil && *in.ShadowDivergence > 0 {
		fail = true
		count("shadow_divergence", in.ShadowDivergence,
			" (>0: true divergence, FAIL)")
	} else {
		count("shadow_divergence", in.ShadowDivergence, "")
	}
	count("shadow_divergence_known_legacy", in.ShadowDivergenceKnownLegacy,
		" (known legacy, excluded from divergence FAIL)")
	count("intake_shadow_missing_fields", in.IntakeShadowMissingFields,
		" (shadow quantification, not a FAIL by itself)")

	// Breakdown must fit inside the aggregate total; if it does not,
	// the counts came from disagreeing windows/queries.
	if in.TransitionRejections != nil && in.ShadowDivergence != nil &&
		in.ShadowDivergenceKnownLegacy != nil && in.IntakeShadowMissingFields != nil {
		breakdown := *in.ShadowDivergence + *in.ShadowDivergenceKnownLegacy + *in.IntakeShadowMissingFields
		if breakdown > *in.TransitionRejections {
			unknown = true
			reasons = append(reasons, fmt.Sprintf(
				"inconsistent: reason_code breakdown=%d > transition_rejections=%d (query windows disagree)",
				breakdown, *in.TransitionRejections))
		}
	}

	switch {
	case in.Healthy == nil:
		unknown = true
		reasons = append(reasons, "healthy=missing (missing != true)")
	case !*in.Healthy:
		fail = true
		reasons = append(reasons, "healthy=false (FAIL)")
	default:
		reasons = append(reasons, "healthy=true")
	}

	verdict := LoopTrueRowPass
	switch {
	case unknown:
		verdict = LoopTrueRowUnknown
	case fail:
		verdict = LoopTrueRowFail
	}
	return LoopTrueRowResult{Verdict: verdict, Reasons: reasons}
}

// LoopTrueRowEvent is one queried row fed to the aggregator: either a
// transition_rejections aggregate row (ReasonCode + Count = its count
// column) or a task_events row (Kind + ReasonCode, Count<=0 = 1 row).
type LoopTrueRowEvent struct {
	Kind       string
	ReasonCode string
	Count      int64
}

// LoopTrueRowCounts mirrors the count fields of LoopTrueRowInput.
type LoopTrueRowCounts struct {
	TransitionRejections        *int64
	ShadowDivergence            *int64
	ShadowDivergenceKnownLegacy *int64
	IntakeShadowMissingFields   *int64
}

// Input joins aggregated counts with the migration/healthy flags.
func (c LoopTrueRowCounts) Input(migrationApplied, healthy *bool) LoopTrueRowInput {
	return LoopTrueRowInput{
		MigrationApplied:            migrationApplied,
		Healthy:                     healthy,
		TransitionRejections:        c.TransitionRejections,
		ShadowDivergence:            c.ShadowDivergence,
		ShadowDivergenceKnownLegacy: c.ShadowDivergenceKnownLegacy,
		IntakeShadowMissingFields:   c.IntakeShadowMissingFields,
	}
}

// AggregateLoopTrueRowEvents folds queried rows into verifier counts.
//
// A nil slice means the query never ran: every count stays missing
// (nil), so the verifier returns UNKNOWN. An empty non-nil slice
// means queried-and-none: present zeros. Classification prefers
// ReasonCode; when it is empty the Kind is tried as the reason code
// (callers grouping task_events by kind). Sampled rows
// (kind=transition_rejected_sample) with any other reason_code count
// toward the transition_rejections total only. Unrelated kinds
// (decision, claimed, ...) are ignored, and a row is never counted
// twice for carrying both kind and reason_code.
func AggregateLoopTrueRowEvents(rows []LoopTrueRowEvent) LoopTrueRowCounts {
	if rows == nil {
		return LoopTrueRowCounts{}
	}
	var total, divergence, knownLegacy, intake int64
	for _, row := range rows {
		n := row.Count
		if n <= 0 {
			n = 1
		}
		code := row.ReasonCode
		if code == "" {
			code = row.Kind
		}
		switch code {
		case shadowDivergenceReason:
			divergence += n
			total += n
		case shadowKnownLegacyReason:
			knownLegacy += n
			total += n
		case intakeShadowMissingFieldsReason:
			intake += n
			total += n
		default:
			if row.Kind == "transition_rejected_sample" || code == "transition_rejections" {
				total += n
			}
			// Anything else is not a rejection row: ignored.
		}
	}
	return LoopTrueRowCounts{
		TransitionRejections:        &total,
		ShadowDivergence:            &divergence,
		ShadowDivergenceKnownLegacy: &knownLegacy,
		IntakeShadowMissingFields:   &intake,
	}
}
