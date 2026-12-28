package c3

// Gate-shaped verdicts (B4-1, k8-5 §3): trunk gate #1/#5/#8 evidence
// must not be forced through the deployment-shaped Verify. The gate
// machines' own validators remain reference oracles; VerifyGate must
// fixture-match them before it takes over issuance (shadow until then).
//
// CanonicalEnforceEnv is the v2 contract name for gate #5. The real
// tree name is still UNKNOWN (ssh session must read compose/code);
// any other name alone is unverified, conflicting values blocked —
// never silently pick the first non-null.
const CanonicalEnforceEnv = "branch_delete_enforce"

type GateInput struct {
	Kind string // trunk_gate_run | trunk_gate_sla | trunk_gate_schema

	// Gate #1 combination gate.
	ChainState     string // ok | broken | "" (unknown)
	CandidateState string // all_green | not_green | ""
	KickedCount    int
	KickedKnown    bool
	BaseSHA        string
	CurrentBaseSHA string // ls-remote readback, must be sha40 to judge stale
	FulltreeVerify string // pass | fail | unverified | ""

	// Gate #5 delete-merged + SLA. Nil = missing (never fill 0).
	EnforceEnv  map[string]*bool
	SLADeleted  *int
	SLARejected *int
	SLASkipped  *int

	// Gate #8 schema collision. Input is a train-set snapshot, never
	// a single train decision (a REJECT train is required evidence).
	CleanLanded       int
	CollisionRejected int
	BehaviorError     bool // eject/orphan/UNKNOWN landed etc.
	ScanComplete      *bool

	Warnings []string
}

func gateVerdict(blocked, missing, warn []string, okReason string) Verdict {
	switch {
	case len(blocked) > 0:
		return Verdict{Blocked, append(append(blocked, missing...), warn...)}
	case len(missing) > 0 || len(warn) > 0:
		return Verdict{Unverified, append(missing, warn...)}
	default:
		return Verdict{Deliverable, []string{okReason}}
	}
}

// VerifyGate issues the three-state verdict for one gate evidence row.
// Blocked > warn-unverified > deliverable (A3), reports never input.
func VerifyGate(in GateInput) Verdict {
	var blocked, missing, warn []string
	for _, w := range in.Warnings {
		warn = append(warn, "warn_present:"+w)
	}
	switch in.Kind {
	case "trunk_gate_run":
		switch in.ChainState {
		case "ok":
		case "broken":
			blocked = append(blocked, "gate1_hash_chain_broken")
		default:
			missing = append(missing, "gate1_chain_unknown")
		}
		switch in.CandidateState {
		case "all_green":
		case "not_green":
			blocked = append(blocked, "gate1_candidates_not_green")
		default:
			missing = append(missing, "gate1_candidates_unknown")
		}
		if !in.KickedKnown || in.KickedCount < 1 {
			missing = append(missing, "gate1_no_red_kicked")
		}
		switch {
		case !sha40Re.MatchString(in.BaseSHA) || !sha40Re.MatchString(in.CurrentBaseSHA):
			// Short-sha readback cannot prove staleness (k8-5 §6).
			missing = append(missing, "gate1_base_sha_not_sha40")
		case in.BaseSHA != in.CurrentBaseSHA:
			blocked = append(blocked, "gate1_base_stale")
		}
		if in.FulltreeVerify != "pass" {
			// fail is evidence but does not close the gate: unverified.
			missing = append(missing, "gate1_fulltree_not_pass:"+in.FulltreeVerify)
		}
		return gateVerdict(blocked, missing, warn,
			"gate1_chain_ok+all_green+red_kicked+base_current+fulltree_pass")
	case "trunk_gate_sla":
		canonical, hasCanonical := in.EnforceEnv[CanonicalEnforceEnv]
		conflict := false
		for name, v := range in.EnforceEnv {
			if name != CanonicalEnforceEnv && v != nil && hasCanonical &&
				canonical != nil && *v != *canonical {
				conflict = true
			}
		}
		switch {
		case conflict:
			blocked = append(blocked, "enforce_env_conflict")
		case !hasCanonical || canonical == nil:
			missing = append(missing, "enforce_env_missing_or_noncanonical")
		case !*canonical:
			blocked = append(blocked, "enforce_env_false")
		}
		if in.SLADeleted == nil || in.SLARejected == nil || in.SLASkipped == nil {
			missing = append(missing, "sla_counts_missing")
		}
		return gateVerdict(blocked, missing, warn, "gate5_enforce_true+sla_counts_complete")
	case "trunk_gate_schema":
		if in.BehaviorError {
			blocked = append(blocked, "gate8_behavior_error")
		}
		if in.CleanLanded < 1 {
			missing = append(missing, "gate8_no_clean_landed")
		}
		if in.CollisionRejected < 1 {
			missing = append(missing, "gate8_no_collision_rejected")
		}
		if in.ScanComplete == nil || !*in.ScanComplete {
			missing = append(missing, "gate8_scan_incomplete")
		}
		return gateVerdict(blocked, missing, warn,
			"gate8_clean_landed+collision_rejected+scan_complete")
	default:
		return Verdict{Unverified, []string{"gate_kind_unknown:" + in.Kind}}
	}
}
