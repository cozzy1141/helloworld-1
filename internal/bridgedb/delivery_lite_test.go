package bridgedb

import "testing"

// K-F B5 delivery lite: pure decision kernel tests (fail-first).

func goodChain() DeliveryChain {
	return DeliveryChain{
		GateTreeHash: "tree1", LandedTreeHash: "tree1", LandedSHA: "sha1",
		BuiltMainSHA: "sha1", BuiltDigest: "sha256:aaa", DeployedDigest: "sha256:aaa",
		CanaryHealthDigest: "sha256:aaa", CanaryEffectDigest: "sha256:aaa",
		PointerDigest: "sha256:aaa", LastCanaryPassDigest: "sha256:aaa",
	}
}

func TestDeliveryLiteChain(t *testing.T) {
	if v := CheckDeliveryChain(goodChain()); !v.OK || v.Freeze || len(v.Violations) != 0 {
		t.Fatalf("good chain: %+v", v)
	}
	cases := []struct {
		name string
		mut  func(*DeliveryChain)
		hop  string
	}{
		{"gate tree", func(c *DeliveryChain) { c.LandedTreeHash = "tree2" }, "gate_tree_hash"},
		{"built sha", func(c *DeliveryChain) { c.BuiltMainSHA = "sha2" }, "built_main_sha"},
		{"deployed digest", func(c *DeliveryChain) { c.DeployedDigest = "sha256:bbb" }, "deployed_digest"},
		{"canary health digest", func(c *DeliveryChain) { c.CanaryHealthDigest = "sha256:bbb" }, "canary_health_digest"},
		{"canary effect digest", func(c *DeliveryChain) { c.CanaryEffectDigest = "sha256:bbb" }, "canary_effect_digest"},
		{"pointer drift", func(c *DeliveryChain) { c.PointerDigest = "sha256:bbb" }, "pointer_digest"},
		{"missing built digest", func(c *DeliveryChain) { c.BuiltDigest = "" }, "deployed_digest"},
	}
	for _, tc := range cases {
		c := goodChain()
		tc.mut(&c)
		v := CheckDeliveryChain(c)
		if v.OK || !v.Freeze {
			t.Fatalf("%s: want freeze, got %+v", tc.name, v)
		}
		found := false
		for _, viol := range v.Violations {
			if viol.Hop == tc.hop && viol.Expected != viol.Actual {
				found = true
			}
		}
		if !found {
			t.Fatalf("%s: no violation hop %s with expected!=actual in %+v", tc.name, tc.hop, v.Violations)
		}
	}
	// Hop not reached yet (both sides empty) is not a violation.
	c := goodChain()
	c.PointerDigest, c.LastCanaryPassDigest = "", ""
	if v := CheckDeliveryChain(c); !v.OK {
		t.Fatalf("unreached pointer hop: %+v", v)
	}
}

func TestDeliveryLiteCanaryHealth(t *testing.T) {
	good := CanaryHealthInput{Healthy: true, FlagReadbackOK: true, TrueRow: true, FatalCount: 0, Digest: "sha256:aaa", DeployedDigest: "sha256:aaa"}
	if v := JudgeCanaryHealth(good); v.Verdict != "PASS" || !v.Advance || v.Rollback {
		t.Fatalf("good health: %+v", v)
	}
	for name, mut := range map[string]func(*CanaryHealthInput){
		"unhealthy":     func(in *CanaryHealthInput) { in.Healthy = false },
		"flag readback": func(in *CanaryHealthInput) { in.FlagReadbackOK = false },
		"no true row":   func(in *CanaryHealthInput) { in.TrueRow = false },
		"fatal":         func(in *CanaryHealthInput) { in.FatalCount = 1 },
		"digest drift":  func(in *CanaryHealthInput) { in.Digest = "sha256:bbb" },
	} {
		in := good
		mut(&in)
		if v := JudgeCanaryHealth(in); v.Verdict != "FAIL" || v.Advance || len(v.Reasons) == 0 {
			t.Fatalf("%s: %+v", name, v)
		}
	}
}

func TestDeliveryLiteCanaryEffect(t *testing.T) {
	base := CanaryEffectInput{Digest: "sha256:aaa", DeployedDigest: "sha256:aaa", RollbackDigest: "sha256:prev"}
	in := base
	in.Verdict = "PASS"
	if v := JudgeCanaryEffect(in); v.Verdict != "PASS" || !v.Advance || v.Rollback {
		t.Fatalf("pass: %+v", v)
	}
	in = base
	in.Verdict = "UNKNOWN"
	in.HasSuccessor, in.SuccessorTTLMS, in.SuccessorOwner = true, 1800000, "owner1"
	if v := JudgeCanaryEffect(in); v.Verdict != "UNKNOWN" || v.Advance || v.Rollback {
		t.Fatalf("unknown must neither advance nor rollback: %+v", v)
	}
	in = base
	in.Verdict = "UNKNOWN" // no successor/TTL/owner
	if v := JudgeCanaryEffect(in); v.Verdict != "UNKNOWN" || v.Advance || v.Rollback || len(v.Reasons) == 0 {
		t.Fatalf("unknown without successor must be flagged: %+v", v)
	}
	in = base
	in.Verdict = "FAIL"
	if v := JudgeCanaryEffect(in); v.Verdict != "FAIL" || v.Advance || !v.Rollback {
		t.Fatalf("fail must roll back: %+v", v)
	}
	in = base
	in.Verdict = "PASS"
	in.Digest = "sha256:bbb" // evidence bound to another object: void
	if v := JudgeCanaryEffect(in); v.Verdict != "UNKNOWN" || v.Advance || v.Rollback {
		t.Fatalf("digest drift voids evidence: %+v", v)
	}
}

func TestDeliveryLiteDeployClaim(t *testing.T) {
	good := DeployClaimInput{ClaimID: "c1", Owner: "owner1", Epoch: 3, CurrentEpoch: 3,
		ExpiresAtMS: 2000, NowMS: 1000, Digest: "sha256:aaa", BuiltDigest: "sha256:aaa", RollbackRef: "sha256:prev"}
	v := JudgeDeployClaim(good)
	if !v.Allowed || v.EnableClaim == nil {
		t.Fatalf("good deploy claim: %+v", v)
	}
	ec := v.EnableClaim
	if ec.Kind != "enable" || ec.ParentClaimID != "c1" || ec.Owner != "owner1" || ec.RollbackRef != "sha256:prev" {
		t.Fatalf("enable claim spec: %+v", ec)
	}
	if ec.DeadlineMS != 1000+30*60*1000 {
		t.Fatalf("enable deadline default +30min: %d", ec.DeadlineMS)
	}
	for name, mut := range map[string]func(*DeployClaimInput){
		"no claim":       func(in *DeployClaimInput) { in.ClaimID = "" },
		"expired":        func(in *DeployClaimInput) { in.NowMS = 2000 },
		"epoch mismatch": func(in *DeployClaimInput) { in.Epoch = 2 },
		"digest drift":   func(in *DeployClaimInput) { in.Digest = "sha256:bbb" },
		"no rollback":    func(in *DeployClaimInput) { in.RollbackRef = "" },
	} {
		in := good
		mut(&in)
		if v := JudgeDeployClaim(in); v.Allowed || v.EnableClaim != nil || v.Reason == "" {
			t.Fatalf("%s must be denied without enable claim: %+v", name, v)
		}
	}
}

func TestDeliveryLiteTrainEject(t *testing.T) {
	members := []TrainMember{
		{ChangeID: "a", IntentAtMS: 100, EjectCount: 0},
		{ChangeID: "b", IntentAtMS: 200, EjectCount: 1, FailureKind: "single"},
		{ChangeID: "c", IntentAtMS: 300, EjectCount: 0},
	}
	v := JudgeTrainEject(members, 0)
	if len(v.Ejected) != 1 || v.Ejected[0] != "b" || len(v.Remaining) != 2 {
		t.Fatalf("single eject, rest continue: %+v", v)
	}
	if !v.CountsAsEject || v.EjectCounts["b"] != 2 {
		t.Fatalf("eject count +1: %+v", v)
	}
	if v.IntentAtMS["b"] != 200 {
		t.Fatalf("intent_at must not reset on eject: %+v", v.IntentAtMS)
	}
	if v.RCARequired {
		t.Fatalf("no RCA below 3: %+v", v)
	}

	env := []TrainMember{
		{ChangeID: "a", IntentAtMS: 100},
		{ChangeID: "b", IntentAtMS: 200, EjectCount: 2, FailureKind: "environment"},
	}
	v = JudgeTrainEject(env, 0)
	if len(v.Ejected) != 0 || v.CountsAsEject || !v.RetrySame || v.EjectCounts["b"] != 2 {
		t.Fatalf("environment red: retry, no eject/attempt count: %+v", v)
	}

	rca := []TrainMember{{ChangeID: "b", IntentAtMS: 200, EjectCount: 2, FailureKind: "conflict"}}
	if v = JudgeTrainEject(rca, 0); !v.RCARequired || v.EjectCounts["b"] != 3 {
		t.Fatalf("eject>=3 same type triggers RCA: %+v", v)
	}
}
