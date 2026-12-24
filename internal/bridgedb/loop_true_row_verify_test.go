package bridgedb

import (
	"strings"
	"testing"
)

func trBool(v bool) *bool  { return &v }
func trInt(v int64) *int64 { return &v }
func trReasons(r LoopTrueRowResult) string {
	return strings.Join(r.Reasons, "; ")
}

func trPassInput() LoopTrueRowInput {
	return LoopTrueRowInput{
		MigrationApplied:            trBool(true),
		Healthy:                     trBool(true),
		TransitionRejections:        trInt(0),
		ShadowDivergence:            trInt(0),
		ShadowDivergenceKnownLegacy: trInt(0),
		IntakeShadowMissingFields:   trInt(0),
	}
}

func TestLoopTrueRowVerifyPass(t *testing.T) {
	r := VerifyLoopTrueRow(trPassInput())
	if r.Verdict != LoopTrueRowPass {
		t.Fatalf("verdict=%s reasons=%s, want PASS", r.Verdict, trReasons(r))
	}
	// Per-item reasons: migration + 4 counts + healthy.
	if len(r.Reasons) != 6 {
		t.Fatalf("reasons=%v, want 6 per-item reasons", r.Reasons)
	}
}

func TestLoopTrueRowVerifyKnownLegacyAndIntakeNotFail(t *testing.T) {
	in := trPassInput()
	in.TransitionRejections = trInt(7)
	in.ShadowDivergenceKnownLegacy = trInt(5)
	in.IntakeShadowMissingFields = trInt(2)
	r := VerifyLoopTrueRow(in)
	if r.Verdict != LoopTrueRowPass {
		t.Fatalf("verdict=%s reasons=%s, want PASS (known_legacy/intake excluded from FAIL)", r.Verdict, trReasons(r))
	}
	if !strings.Contains(trReasons(r), "shadow_divergence_known_legacy=5") {
		t.Fatalf("reasons missing known_legacy count: %s", trReasons(r))
	}
}

func TestLoopTrueRowVerifyFailDivergence(t *testing.T) {
	in := trPassInput()
	in.TransitionRejections = trInt(3)
	in.ShadowDivergence = trInt(3)
	r := VerifyLoopTrueRow(in)
	if r.Verdict != LoopTrueRowFail {
		t.Fatalf("verdict=%s reasons=%s, want FAIL", r.Verdict, trReasons(r))
	}
	if !strings.Contains(trReasons(r), "shadow_divergence=3") {
		t.Fatalf("reasons must list divergence count: %s", trReasons(r))
	}
}

func TestLoopTrueRowVerifyFailUnhealthy(t *testing.T) {
	in := trPassInput()
	in.Healthy = trBool(false)
	r := VerifyLoopTrueRow(in)
	if r.Verdict != LoopTrueRowFail {
		t.Fatalf("verdict=%s reasons=%s, want FAIL", r.Verdict, trReasons(r))
	}
}

func TestLoopTrueRowVerifyUnknownMigration(t *testing.T) {
	for name, mig := range map[string]*bool{"not_applied": trBool(false), "missing": nil} {
		in := trPassInput()
		in.MigrationApplied = mig
		r := VerifyLoopTrueRow(in)
		if r.Verdict != LoopTrueRowUnknown {
			t.Fatalf("%s: verdict=%s reasons=%s, want UNKNOWN", name, r.Verdict, trReasons(r))
		}
	}
}

func TestLoopTrueRowVerifyUnknownMissingCounts(t *testing.T) {
	// Missing != 0: each absent count (and absent healthy) is UNKNOWN,
	// never silently treated as zero/true.
	cases := map[string]func(*LoopTrueRowInput){
		"transition_rejections":          func(in *LoopTrueRowInput) { in.TransitionRejections = nil },
		"shadow_divergence":              func(in *LoopTrueRowInput) { in.ShadowDivergence = nil },
		"shadow_divergence_known_legacy": func(in *LoopTrueRowInput) { in.ShadowDivergenceKnownLegacy = nil },
		"intake_shadow_missing_fields":   func(in *LoopTrueRowInput) { in.IntakeShadowMissingFields = nil },
		"healthy":                        func(in *LoopTrueRowInput) { in.Healthy = nil },
	}
	for name, drop := range cases {
		in := trPassInput()
		drop(&in)
		r := VerifyLoopTrueRow(in)
		if r.Verdict != LoopTrueRowUnknown {
			t.Fatalf("missing %s: verdict=%s reasons=%s, want UNKNOWN", name, r.Verdict, trReasons(r))
		}
		if !strings.Contains(trReasons(r), name+"=missing") {
			t.Fatalf("missing %s: reasons must name it missing: %s", name, trReasons(r))
		}
	}
}

func TestLoopTrueRowVerifyUnknownNegativeAndInconsistent(t *testing.T) {
	in := trPassInput()
	in.ShadowDivergence = trInt(-1)
	if r := VerifyLoopTrueRow(in); r.Verdict != LoopTrueRowUnknown {
		t.Fatalf("negative: verdict=%s reasons=%s, want UNKNOWN", r.Verdict, trReasons(r))
	}
	// Breakdown exceeding the aggregate total means the query windows
	// disagree; that is UNKNOWN, not PASS/FAIL on bad data.
	in = trPassInput()
	in.TransitionRejections = trInt(1)
	in.ShadowDivergenceKnownLegacy = trInt(5)
	if r := VerifyLoopTrueRow(in); r.Verdict != LoopTrueRowUnknown {
		t.Fatalf("inconsistent: verdict=%s reasons=%s, want UNKNOWN", r.Verdict, trReasons(r))
	}
}

func TestLoopTrueRowVerifyUnknownPrecedesFailButListsIt(t *testing.T) {
	// Migration gate first (spec order): verdict UNKNOWN, but the
	// observed divergence is still listed so it is not masked.
	in := trPassInput()
	in.MigrationApplied = trBool(false)
	in.TransitionRejections = trInt(2)
	in.ShadowDivergence = trInt(2)
	r := VerifyLoopTrueRow(in)
	if r.Verdict != LoopTrueRowUnknown {
		t.Fatalf("verdict=%s reasons=%s, want UNKNOWN", r.Verdict, trReasons(r))
	}
	if !strings.Contains(trReasons(r), "shadow_divergence=2") {
		t.Fatalf("reasons must still list divergence: %s", trReasons(r))
	}
}

func TestLoopTrueRowVerifyAggregate(t *testing.T) {
	// nil slice = query not run => every count missing.
	c := AggregateLoopTrueRowEvents(nil)
	if c.TransitionRejections != nil || c.ShadowDivergence != nil ||
		c.ShadowDivergenceKnownLegacy != nil || c.IntakeShadowMissingFields != nil {
		t.Fatalf("nil rows: counts=%+v, want all missing", c)
	}
	// Empty non-nil slice = queried, nothing found => present zeros.
	c = AggregateLoopTrueRowEvents([]LoopTrueRowEvent{})
	if c.TransitionRejections == nil || *c.TransitionRejections != 0 ||
		c.ShadowDivergence == nil || *c.ShadowDivergence != 0 {
		t.Fatalf("empty rows: counts=%+v, want present zeros", c)
	}

	rows := []LoopTrueRowEvent{
		// transition_rejections aggregate rows: Count is the count column.
		{ReasonCode: "shadow_divergence", Count: 2},
		{ReasonCode: "shadow_divergence_known_legacy", Count: 5},
		{ReasonCode: "intake_shadow_missing_fields", Count: 3},
		// task_events sampled row: kind + reason_code, one row = 1,
		// must not double-count kind and reason_code.
		{Kind: "transition_rejected_sample", ReasonCode: "shadow_divergence"},
		// Sampled row with another reason: total only.
		{Kind: "transition_rejected_sample", ReasonCode: "shadow_error"},
		// Kind carrying the reason code (caller grouped by kind).
		{Kind: "intake_shadow_missing_fields", Count: 1},
		// Unrelated task_events kinds are ignored.
		{Kind: "decision", ReasonCode: ""},
		{Kind: "claimed"},
	}
	c = AggregateLoopTrueRowEvents(rows)
	if *c.ShadowDivergence != 3 {
		t.Fatalf("shadow_divergence=%d, want 3", *c.ShadowDivergence)
	}
	if *c.ShadowDivergenceKnownLegacy != 5 {
		t.Fatalf("known_legacy=%d, want 5", *c.ShadowDivergenceKnownLegacy)
	}
	if *c.IntakeShadowMissingFields != 4 {
		t.Fatalf("intake=%d, want 4", *c.IntakeShadowMissingFields)
	}
	// Total = 2+5+3+1+1+1 = 13 (decision/claimed excluded).
	if *c.TransitionRejections != 13 {
		t.Fatalf("transition_rejections=%d, want 13", *c.TransitionRejections)
	}

	// Aggregate feeds the verifier directly.
	r := VerifyLoopTrueRow(c.Input(trBool(true), trBool(true)))
	if r.Verdict != LoopTrueRowFail {
		t.Fatalf("aggregated verdict=%s reasons=%s, want FAIL (divergence=3)", r.Verdict, trReasons(r))
	}
	clean := AggregateLoopTrueRowEvents([]LoopTrueRowEvent{
		{ReasonCode: "shadow_divergence_known_legacy", Count: 4},
	})
	r = VerifyLoopTrueRow(clean.Input(trBool(true), trBool(true)))
	if r.Verdict != LoopTrueRowPass {
		t.Fatalf("clean verdict=%s reasons=%s, want PASS", r.Verdict, trReasons(r))
	}
	// Nil aggregate + applied/healthy still UNKNOWN (missing != 0).
	r = VerifyLoopTrueRow(AggregateLoopTrueRowEvents(nil).Input(trBool(true), trBool(true)))
	if r.Verdict != LoopTrueRowUnknown {
		t.Fatalf("nil aggregate verdict=%s, want UNKNOWN", r.Verdict)
	}
}
