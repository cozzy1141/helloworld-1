package bridgedb

import (
	"reflect"
	"testing"
)

func boolp(b bool) *bool { return &b }

func validIntake() IntakeGateInput {
	return IntakeGateInput{
		Owner:            "main-session",
		DeadlineAt:       2000,
		Now:              1000,
		Topology:         "pipeline",
		FactClass:        "fact",
		FailFirstRef:     "acceptance/b4.sh@abc123",
		GuardrailClass:   "cognitive",
		SuccessorTrigger: "deterministic_failure",
		Project:          "bridge",
		Repo:             "bridge",
		MemClass:         "standard",
		DeliveryRequired: boolp(true),
	}
}

func TestGateLiteIntake(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(*IntakeGateInput)
		want   []string
	}{
		{"valid", func(*IntakeGateInput) {}, nil},
		{"missing owner", func(in *IntakeGateInput) { in.Owner = " " }, []string{"missing_owner"}},
		{"missing deadline", func(in *IntakeGateInput) { in.DeadlineAt = 0 }, []string{"missing_deadline"}},
		{"expired deadline", func(in *IntakeGateInput) { in.DeadlineAt = 999 }, []string{"deadline_expired"}},
		{"missing topology", func(in *IntakeGateInput) { in.Topology = "" }, []string{"missing_topology"}},
		{"invalid topology", func(in *IntakeGateInput) { in.Topology = "swarm" }, []string{"invalid_topology"}},
		{"debate fact refused", func(in *IntakeGateInput) {
			in.Topology, in.WrittenReason = "debate", "explore options"
		}, []string{"debate_for_fact"}},
		{"debate no reason", func(in *IntakeGateInput) {
			in.Topology, in.FactClass = "debate", "soft"
		}, []string{"debate_without_written_reason"}},
		{"debate soft with reason ok", func(in *IntakeGateInput) {
			in.Topology, in.FactClass, in.WrittenReason = "debate", "soft", "explore options"
		}, nil},
		{"no hard acceptance", func(in *IntakeGateInput) { in.FailFirstRef = "" },
			[]string{"missing_hard_acceptance"}},
		{"rubric without hash", func(in *IntakeGateInput) {
			in.FailFirstRef, in.RubricRef = "", "rubric/b4-intake"
		}, []string{"rubric_without_frozen_hash"}},
		{"rubric with hash ok", func(in *IntakeGateInput) {
			in.FailFirstRef, in.RubricRef, in.RubricHash = "", "rubric/b4-intake", "sha256:aa"
		}, nil},
		{"missing guardrail class", func(in *IntakeGateInput) { in.GuardrailClass = "" },
			[]string{"missing_guardrail_class"}},
		{"invalid guardrail class", func(in *IntakeGateInput) { in.GuardrailClass = "vibes" },
			[]string{"invalid_guardrail_class"}},
		{"resource without refs", func(in *IntakeGateInput) { in.GuardrailClass = "resource" },
			[]string{"resource_without_guardrail_refs"}},
		{"resource with refs ok", func(in *IntakeGateInput) {
			in.GuardrailClass, in.GuardrailRefs = "resource", []string{"traffic-gate"}
		}, nil},
		{"missing successor trigger", func(in *IntakeGateInput) { in.SuccessorTrigger = "" },
			[]string{"missing_successor_trigger"}},
		{"invalid successor trigger", func(in *IntakeGateInput) { in.SuccessorTrigger = "whenever" },
			[]string{"invalid_successor_trigger"}},
		{"missing project repo", func(in *IntakeGateInput) { in.Project, in.Repo = "", "" },
			[]string{"missing_project", "missing_repo"}},
		{"missing mem class", func(in *IntakeGateInput) { in.MemClass = "" },
			[]string{"missing_mem_class"}},
		{"invalid mem class", func(in *IntakeGateInput) { in.MemClass = "huge" },
			[]string{"invalid_mem_class"}},
		{"heavy without budget", func(in *IntakeGateInput) { in.MemClass = "heavy" },
			[]string{"heavy_without_mem_budget"}},
		{"backtest without budget", func(in *IntakeGateInput) { in.Class = "backtest" },
			[]string{"backtest_without_mem_budget"}},
		{"missing delivery_required", func(in *IntakeGateInput) { in.DeliveryRequired = nil },
			[]string{"missing_delivery_required"}},
		{"delivery false predeclared at intake ok", func(in *IntakeGateInput) {
			in.DeliveryRequired, in.DeliveryDeclaredPhase = boolp(false), "intake"
		}, nil},
		{"delivery false posthoc refused", func(in *IntakeGateInput) {
			in.DeliveryRequired, in.DeliveryDeclaredPhase = boolp(false), "posthoc"
		}, []string{"delivery_false_not_predeclared"}},
		{"delivery rejudged true to false refused", func(in *IntakeGateInput) {
			in.PriorDeliveryRequired, in.DeliveryRequired = boolp(true), boolp(false)
			in.DeliveryDeclaredPhase = "intake"
		}, []string{"delivery_required_rejudged"}},
		{"delivery rejudged false to true refused", func(in *IntakeGateInput) {
			in.PriorDeliveryRequired, in.DeliveryRequired = boolp(false), boolp(true)
		}, []string{"delivery_required_rejudged"}},
		{"delivery unchanged ok", func(in *IntakeGateInput) {
			in.PriorDeliveryRequired, in.DeliveryRequired = boolp(false), boolp(false)
		}, nil},
		{"multiple violations itemised in order", func(in *IntakeGateInput) {
			in.Owner, in.Topology, in.GuardrailClass = "", "swarm", ""
		}, []string{"missing_owner", "invalid_topology", "missing_guardrail_class"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := validIntake()
			c.mutate(&in)
			got := ValidateIntakeGate(in)
			if !reflect.DeepEqual(got, c.want) {
				t.Fatalf("ValidateIntakeGate = %v, want %v", got, c.want)
			}
		})
	}
}

func validEval() EvalGateInput {
	return EvalGateInput{
		Class:          "normal",
		GateKind:       "pre_merge",
		Layers:         []string{"L1", "L2"},
		ReceiptPresent: true,
		Trust:          "evidenced",
	}
}

func TestGateLiteEval(t *testing.T) {
	score := 0.97
	cases := []struct {
		name        string
		mutate      func(*EvalGateInput)
		wantVerdict string
		wantReasons []string
	}{
		{"pass L1+L2", func(*EvalGateInput) {}, "PASS", nil},
		{"pass L1+L3", func(in *EvalGateInput) { in.Layers = []string{"L1", "L3"} }, "PASS", nil},
		{"L1 only unknown", func(in *EvalGateInput) { in.Layers = []string{"L1"} },
			"UNKNOWN", []string{"insufficient_evidence_layers"}},
		{"L2 only unknown", func(in *EvalGateInput) { in.Layers = []string{"L2"} },
			"UNKNOWN", []string{"insufficient_evidence_layers"}},
		{"L4 static only unknown", func(in *EvalGateInput) { in.Layers = []string{"L4"} },
			"UNKNOWN", []string{"insufficient_evidence_layers"}},
		{"P0 needs L2+L3", func(in *EvalGateInput) { in.Class = "P0" },
			"UNKNOWN", []string{"p0_needs_l2_and_l3"}},
		{"P0 pass L1+L2+L3", func(in *EvalGateInput) {
			in.Class, in.Layers = "P0", []string{"L1", "L2", "L3"}
		}, "PASS", nil},
		{"healthy only never pass", func(in *EvalGateInput) { in.HealthyOnly = true },
			"UNKNOWN", []string{"healthy_only_never_pass"}},
		{"warn present unknown", func(in *EvalGateInput) { in.WarnPresent = true },
			"UNKNOWN", []string{"warn_present"}},
		{"verifier required unmet unknown", func(in *EvalGateInput) {
			in.VerifierRequired = true
		}, "UNKNOWN", []string{"verifier_required_unmet"}},
		{"verifier required met pass", func(in *EvalGateInput) {
			in.VerifierRequired, in.VerifierEvidence = true, true
		}, "PASS", nil},
		{"llm absolute score refused", func(in *EvalGateInput) {
			in.LLMAbsoluteScore = &score
		}, "UNKNOWN", []string{"llm_absolute_score_rejected"}},
		{"receipt missing unknown", func(in *EvalGateInput) { in.ReceiptPresent = false },
			"UNKNOWN", []string{"receipt_missing"}},
		{"trust below evidenced unknown", func(in *EvalGateInput) { in.Trust = "claimed" },
			"UNKNOWN", []string{"trust_below_evidenced"}},
		{"invalid gate kind unknown", func(in *EvalGateInput) { in.GateKind = "whenever" },
			"UNKNOWN", []string{"invalid_gate_kind"}},
		{"hard fail is FAIL", func(in *EvalGateInput) { in.HardFail = true },
			"FAIL", []string{"hard_check_failed"}},
		{"multiple unknowns itemised", func(in *EvalGateInput) {
			in.WarnPresent, in.VerifierRequired = true, true
		}, "UNKNOWN", []string{"warn_present", "verifier_required_unmet"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := validEval()
			c.mutate(&in)
			got := JudgeEvalGate(in)
			if got.Verdict != c.wantVerdict || !reflect.DeepEqual(got.Reasons, c.wantReasons) {
				t.Fatalf("JudgeEvalGate = %+v, want verdict=%s reasons=%v",
					got, c.wantVerdict, c.wantReasons)
			}
		})
	}
}

func TestGateLiteSuccessor(t *testing.T) {
	valid := SuccessorGateInput{
		FailurePacketRef: "fp/task-1/attempt-1",
		DeltaDeclared:    "split into two smaller tasks",
		Signature:        SuccessorShapeSignature("pipeline", "bridge", "split"),
		PrevSignature:    SuccessorShapeSignature("pipeline", "bridge", "retry-same"),
	}
	cases := []struct {
		name   string
		mutate func(*SuccessorGateInput)
		want   []string
	}{
		{"valid", func(*SuccessorGateInput) {}, nil},
		{"missing failure packet", func(in *SuccessorGateInput) { in.FailurePacketRef = " " },
			[]string{"missing_failure_packet"}},
		{"missing delta", func(in *SuccessorGateInput) { in.DeltaDeclared = "" },
			[]string{"missing_delta"}},
		{"same shape signature", func(in *SuccessorGateInput) { in.Signature = in.PrevSignature },
			[]string{"same_shape_signature"}},
		{"missing signature", func(in *SuccessorGateInput) { in.Signature = "" },
			[]string{"missing_signature"}},
		{"same reason streak with same shape", func(in *SuccessorGateInput) {
			in.Signature, in.SameReasonStreak = in.PrevSignature, 2
		}, []string{"same_shape_signature", "same_reason_streak_exceeded"}},
		{"all missing itemised", func(in *SuccessorGateInput) {
			in.FailurePacketRef, in.DeltaDeclared, in.Signature = "", "", ""
		}, []string{"missing_failure_packet", "missing_delta", "missing_signature"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := valid
			c.mutate(&in)
			got := ValidateSuccessorGate(in)
			if !reflect.DeepEqual(got, c.want) {
				t.Fatalf("ValidateSuccessorGate = %v, want %v", got, c.want)
			}
		})
	}
}

func TestGateLiteSignature(t *testing.T) {
	a := SuccessorShapeSignature("pipeline", "bridge", "split")
	b := SuccessorShapeSignature(" pipeline ", "BRIDGE", "split")
	if a == "" || a != b {
		t.Fatalf("signature not deterministic/normalised: %q vs %q", a, b)
	}
	if a == SuccessorShapeSignature("pipeline", "bridge", "retry-same") {
		t.Fatal("different approach must change signature")
	}
}
