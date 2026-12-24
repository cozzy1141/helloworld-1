package bridgedb

import "testing"

func extLiteIntP(v int) *int    { return &v }
func extLiteBoolP(v bool) *bool { return &v }

func extLiteKinds(fs []ExtLiteFinding) map[string]ExtLiteFinding {
	m := map[string]ExtLiteFinding{}
	for _, f := range fs {
		m[f.Kind] = f
	}
	return m
}

func TestReconcilerExtLiteGitDeploy(t *testing.T) {
	const now = int64(1_000_000)
	base := ExtLiteGitDeployInput{
		NowMs: now, MergedBranchMaxAgeMs: 1000, TrainCandidateTTLMs: 1000,
		Changes: []ExtLiteChangeInput{{
			ChangeID: "c1", HeadSHA: "aaa", BaseSHA: "bbb", Ancestry: ExtLiteAncestryHeadContainsBase,
			LandedTreeHash: "tree1", GateTreeHash: "tree1",
			Branch: "feat/x", Merged: true, BranchDeleted: true, MergedAtMs: now - 10,
		}},
		Deploy: ExtLiteDeployInput{
			Deployed: true, DeployDigest: "sha256:d1", LastCanaryPassDigest: "sha256:d1",
			EnableClaimID: "claim1", EnableClaimOwner: "main", EnableClaimDeadlineMs: now + 1000,
		},
	}
	cases := []struct {
		name   string
		mutate func(*ExtLiteGitDeployInput)
		want   string // finding kind, "" = clean
	}{
		{"clean", func(in *ExtLiteGitDeployInput) {}, ""},
		{"diverged incident", func(in *ExtLiteGitDeployInput) {
			in.Changes[0].Ancestry = ExtLiteAncestryDiverged
		}, "git_diverged_incident"},
		{"tree hash mismatch", func(in *ExtLiteGitDeployInput) {
			in.Changes[0].LandedTreeHash = "tree2"
		}, "tree_hash_mismatch"},
		{"merged branch stale", func(in *ExtLiteGitDeployInput) {
			in.Changes[0].BranchDeleted = false
			in.Changes[0].MergedAtMs = now - 5000
		}, "merged_branch_stale"},
		{"train candidate zombie", func(in *ExtLiteGitDeployInput) {
			in.Changes[0].TrainCandidate = true
			in.Changes[0].TrainCandidateSinceMs = now - 5000
		}, "train_candidate_zombie"},
		{"deployed no enable claim", func(in *ExtLiteGitDeployInput) {
			in.Deploy.EnableClaimID = ""
		}, "deployed_no_enable_claim"},
		{"enable claim expired p0", func(in *ExtLiteGitDeployInput) {
			in.Deploy.EnableClaimDeadlineMs = now - 1
		}, "enable_claim_expired_p0"},
		{"deploy digest mismatch canary", func(in *ExtLiteGitDeployInput) {
			in.Deploy.DeployDigest = "sha256:other"
		}, "deploy_digest_mismatch"},
		{"missing ancestry unknown", func(in *ExtLiteGitDeployInput) {
			in.Changes[0].Ancestry = ExtLiteAncestryUnknown
		}, "unknown"},
		{"missing tree hash unknown", func(in *ExtLiteGitDeployInput) {
			in.Changes[0].GateTreeHash = ""
		}, "unknown"},
		{"missing merged_at unknown", func(in *ExtLiteGitDeployInput) {
			in.Changes[0].BranchDeleted = false
			in.Changes[0].MergedAtMs = 0
		}, "unknown"},
		{"missing digest unknown", func(in *ExtLiteGitDeployInput) {
			in.Deploy.LastCanaryPassDigest = ""
		}, "unknown"},
		{"missing claim deadline unknown", func(in *ExtLiteGitDeployInput) {
			in.Deploy.EnableClaimDeadlineMs = 0
		}, "unknown"},
		{"missing threshold unknown", func(in *ExtLiteGitDeployInput) {
			in.MergedBranchMaxAgeMs = 0
			in.Changes[0].BranchDeleted = false
		}, "unknown"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := base
			in.Changes = append([]ExtLiteChangeInput(nil), base.Changes...)
			tc.mutate(&in)
			got := JudgeGitDeployLite(in)
			kinds := extLiteKinds(got)
			if tc.want == "" {
				if len(got) != 0 {
					t.Fatalf("want clean, got %+v", got)
				}
				return
			}
			f, ok := kinds[tc.want]
			if !ok {
				t.Fatalf("want kind %s, got %+v", tc.want, got)
			}
			if tc.want == "unknown" && f.ReasonCode == "" {
				t.Fatalf("unknown must carry reason code: %+v", f)
			}
			if tc.want == "enable_claim_expired_p0" && (f.Severity != "P0" || f.Owner != "main") {
				t.Fatalf("expired claim must be P0 with owner: %+v", f)
			}
		})
	}
}

func extLiteDeadPool(name string) ExtLitePoolSignals {
	return ExtLitePoolSignals{
		Pool: name, Registered: extLiteIntP(3), HeartbeatAlive: extLiteIntP(0),
		SpawnAttempts: extLiteIntP(10), SpawnFailures: extLiteIntP(9),
		RelayAgents: extLiteIntP(0), TranscriptGrowing: extLiteBoolP(false),
		CountsConsistent: extLiteBoolP(true),
	}
}
func extLiteAlivePool(name string) ExtLitePoolSignals {
	return ExtLitePoolSignals{
		Pool: name, Registered: extLiteIntP(3), HeartbeatAlive: extLiteIntP(3),
		SpawnAttempts: extLiteIntP(10), SpawnFailures: extLiteIntP(0),
		RelayAgents: extLiteIntP(3), TranscriptGrowing: extLiteBoolP(true),
		CountsConsistent: extLiteBoolP(true),
	}
}

func TestReconcilerExtLitePoolCollapse(t *testing.T) {
	th := ExtLitePoolThresholds{SpawnFailureRate: 0.5, MinSignals: 2}
	cases := []struct {
		name  string
		pools []ExtLitePoolSignals
		want  string
	}{
		{"all alive ok", []ExtLitePoolSignals{extLiteAlivePool("a"), extLiteAlivePool("b")}, "ok"},
		{"single signal not collapse", []ExtLitePoolSignals{
			{Pool: "a", RelayAgents: extLiteIntP(0), CountsConsistent: extLiteBoolP(true)},
			extLiteAlivePool("b"),
		}, "unknown"},
		{"count inconsistent unknown not zero", []ExtLitePoolSignals{
			func() ExtLitePoolSignals {
				p := extLiteDeadPool("a")
				p.CountsConsistent = extLiteBoolP(false)
				return p
			}(),
			extLiteAlivePool("b"),
		}, "unknown"},
		{"one pool dead degraded", []ExtLitePoolSignals{extLiteDeadPool("a"), extLiteAlivePool("b")}, "degraded"},
		{"multi pool dead freeze", []ExtLitePoolSignals{extLiteDeadPool("a"), extLiteDeadPool("b"), extLiteAlivePool("c")}, "freeze_new_claim"},
		{"all dead parked intent only", []ExtLitePoolSignals{extLiteDeadPool("a"), extLiteDeadPool("b")}, "parked_intent_only"},
		{"no pools unknown", nil, "unknown"},
		{"conflicting signals unknown", []ExtLitePoolSignals{
			func() ExtLitePoolSignals {
				p := extLiteDeadPool("a")
				p.TranscriptGrowing = extLiteBoolP(true)
				return p
			}(),
			extLiteAlivePool("b"),
		}, "unknown"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			v := JudgePoolCollapseLite(ExtLitePoolInput{Pools: tc.pools, Thresholds: th})
			if v.Level != tc.want {
				t.Fatalf("level=%s want %s findings=%+v", v.Level, tc.want, v.Findings)
			}
		})
	}
	// incident fingerprint dedup: same fingerprint only one incident
	in := ExtLitePoolInput{Pools: []ExtLitePoolSignals{extLiteDeadPool("a"), extLiteAlivePool("b")}, Thresholds: th}
	v1 := JudgePoolCollapseLite(in)
	if !v1.CreateIncident || v1.IncidentFingerprint == "" {
		t.Fatalf("first collapse must create incident: %+v", v1)
	}
	in.ExistingIncidentFingerprints = []string{v1.IncidentFingerprint}
	v2 := JudgePoolCollapseLite(in)
	if v2.CreateIncident || v2.IncidentFingerprint != v1.IncidentFingerprint {
		t.Fatalf("same fingerprint must dedup to one incident: %+v vs %+v", v1, v2)
	}
	// missing threshold input => UNKNOWN, never invented cap
	v3 := JudgePoolCollapseLite(ExtLitePoolInput{Pools: []ExtLitePoolSignals{extLiteDeadPool("a")}})
	if v3.Level != "unknown" {
		t.Fatalf("missing thresholds must be unknown, got %+v", v3)
	}
}

func extLiteGoodCheckpoint() ExtLiteCheckpoint {
	return ExtLiteCheckpoint{
		HeadSHA: "abc123", Completed: []string{"impl"}, Excluded: []string{"deploy"},
		HypothesisNext: "merge then canary", FailurePacketHash: "sha256:f",
		InputPacketHash: "sha256:i", InputDelta: "retry with smaller split",
		LastHandleEventID: "ev-42", Seq: 7, PrevSeq: 6,
		SideEffects: []ExtLiteSideEffect{{Name: "push_branch", Status: "done"}, {Name: "notify", Status: "unknown"}},
		Body:        "summary only, credential via cred://cloud/example",
	}
}

func TestReconcilerExtLiteCheckpoint(t *testing.T) {
	if v := ValidateCheckpointLite(extLiteGoodCheckpoint()); !v.OK {
		t.Fatalf("good checkpoint rejected: %+v", v)
	}
	cases := []struct {
		name    string
		mutate  func(*ExtLiteCheckpoint)
		missing string
	}{
		{"no head", func(c *ExtLiteCheckpoint) { c.HeadSHA = "" }, "head_sha"},
		{"no completed", func(c *ExtLiteCheckpoint) { c.Completed = nil }, "completed"},
		{"no excluded", func(c *ExtLiteCheckpoint) { c.Excluded = nil }, "excluded"},
		{"no hypothesis", func(c *ExtLiteCheckpoint) { c.HypothesisNext = "" }, "hypothesis_next"},
		{"no failure hash", func(c *ExtLiteCheckpoint) { c.FailurePacketHash = "" }, "failure_packet_hash"},
		{"no input hash", func(c *ExtLiteCheckpoint) { c.InputPacketHash = "" }, "input_packet_hash"},
		{"no input delta", func(c *ExtLiteCheckpoint) { c.InputDelta = "" }, "input_delta"},
		{"no last handle", func(c *ExtLiteCheckpoint) { c.LastHandleEventID = "" }, "last_handle_event_id"},
		{"seq not monotonic", func(c *ExtLiteCheckpoint) { c.Seq = 6 }, "seq_not_monotonic"},
		{"no side effects", func(c *ExtLiteCheckpoint) { c.SideEffects = nil }, "side_effects"},
		{"side effect status invalid", func(c *ExtLiteCheckpoint) { c.SideEffects[0].Status = "maybe" }, "side_effect_status:push_branch"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cp := extLiteGoodCheckpoint()
			tc.mutate(&cp)
			v := ValidateCheckpointLite(cp)
			if v.OK {
				t.Fatalf("want reject, got OK")
			}
			found := false
			for _, m := range v.Missing {
				if m == tc.missing {
					found = true
				}
			}
			if !found {
				t.Fatalf("missing %q not named in %v", tc.missing, v.Missing)
			}
		})
	}
	// credential scan: plaintext patterns refused, cred_ref allowed (good case above)
	for _, body := range []string{
		"api_key = sk-live-1234567890abcdef",
		"password: hunter2plaintext",
		"token=ghp_1234567890abcdefghij",
		"-----BEGIN RSA PRIVATE KEY-----",
		"Authorization: Bearer abcdef1234567890",
	} {
		cp := extLiteGoodCheckpoint()
		cp.Body = body
		v := ValidateCheckpointLite(cp)
		if v.OK || extLiteKinds(v.Findings)["credential_in_checkpoint"].Kind == "" {
			t.Fatalf("credential body %q must be refused: %+v", body, v)
		}
	}
}

func TestReconcilerExtLiteParkSalvageSuccessor(t *testing.T) {
	if v := JudgeParkTransitionLite("", "pool recovers"); v.OK {
		t.Fatalf("parked without checkpoint_ref must be refused")
	}
	if v := JudgeParkTransitionLite("ckpt-1", ""); v.OK {
		t.Fatalf("parked without wake condition must be refused")
	}
	if v := JudgeParkTransitionLite("ckpt-1", "pool recovers"); !v.OK {
		t.Fatalf("parked with ref+wake must pass: %+v", v)
	}
	// salvage timeout => salvage_gap explicit; in-budget/completed clean; missing input unknown
	if fs := JudgeSalvageLite(1000, 1000+20*60*1000, 10*60*1000, false); extLiteKinds(fs)["salvage_gap"].Kind == "" {
		t.Fatalf("salvage timeout must name salvage_gap: %+v", fs)
	}
	if fs := JudgeSalvageLite(1000, 2000, 10*60*1000, false); len(fs) != 0 {
		t.Fatalf("in-budget salvage must be clean: %+v", fs)
	}
	if fs := JudgeSalvageLite(0, 2000, 0, false); extLiteKinds(fs)["unknown"].ReasonCode == "" {
		t.Fatalf("missing salvage input must be unknown with reason: %+v", fs)
	}
	// successor same-shape: dedup_key unchanged, attempt+1, delta required
	good := ExtLiteSuccessorShape{PrevDedupKey: "k1", NewDedupKey: "k1", PrevAttemptNo: 2, NewAttemptNo: 3, Delta: "smaller split", FailurePacketRef: "fp-1"}
	if v := ValidateSuccessorShapeLite(good); !v.OK {
		t.Fatalf("good successor shape rejected: %+v", v)
	}
	for name, mut := range map[string]func(*ExtLiteSuccessorShape){
		"dedup changed":  func(s *ExtLiteSuccessorShape) { s.NewDedupKey = "k2" },
		"attempt not +1": func(s *ExtLiteSuccessorShape) { s.NewAttemptNo = 4 },
		"delta empty":    func(s *ExtLiteSuccessorShape) { s.Delta = " " },
		"no failure pkt": func(s *ExtLiteSuccessorShape) { s.FailurePacketRef = "" },
	} {
		s := good
		mut(&s)
		if v := ValidateSuccessorShapeLite(s); v.OK {
			t.Fatalf("%s: want reject", name)
		}
	}
}
