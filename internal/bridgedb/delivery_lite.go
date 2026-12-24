package bridgedb

// K-F B5 delivery lite (taskbook-B5-delivery): deterministic pure
// decision kernel for the delivery chain's second half. No tables, no
// flags, no production wiring: callers (transition guard, reconciler,
// keeper) feed observed values and act on the verdict. Complements
// transition.go guardCheck (single-hop field checks) with whole-chain
// per-hop reconciliation, canary two-gate judging, deploy->enable
// claim construction and combination-gate eject judging. Event kinds
// already exist in B1EventKinds (train_ejected, canary_health,
// canary_effect, decision); this file only decides, never writes.

// --- digest invariant chain -------------------------------------------

// DeliveryChain carries one observed value per hop. A hop whose both
// sides are empty has not been reached yet and is skipped; exactly
// one side empty is a violation (missing is never a pass).
type DeliveryChain struct {
	GateTreeHash         string
	LandedTreeHash       string
	LandedSHA            string
	BuiltMainSHA         string
	BuiltDigest          string
	DeployedDigest       string
	CanaryHealthDigest   string
	CanaryEffectDigest   string
	PointerDigest        string
	LastCanaryPassDigest string
}

type DeliveryHopViolation struct {
	Hop      string `json:"hop"`
	Expected string `json:"expected"`
	Actual   string `json:"actual"`
}

type DeliveryChainVerdict struct {
	OK         bool                   `json:"ok"`
	Freeze     bool                   `json:"freeze"`
	Violations []DeliveryHopViolation `json:"violations,omitempty"`
}

// CheckDeliveryChain verifies every hop of the invariant chain:
// gate.tree_hash==landed, built.main_sha==landed sha,
// deployed.digest==built.digest, both canary gates' digest==
// deployed.digest, deployment pointer==latest canary PASS digest.
// Any mismatch freezes the task/train; the caller records a decision
// event carrying expected/actual. Never auto-corrects.
func CheckDeliveryChain(c DeliveryChain) DeliveryChainVerdict {
	hops := []DeliveryHopViolation{
		{Hop: "gate_tree_hash", Expected: c.GateTreeHash, Actual: c.LandedTreeHash},
		{Hop: "built_main_sha", Expected: c.LandedSHA, Actual: c.BuiltMainSHA},
		{Hop: "deployed_digest", Expected: c.BuiltDigest, Actual: c.DeployedDigest},
		{Hop: "canary_health_digest", Expected: c.DeployedDigest, Actual: c.CanaryHealthDigest},
		{Hop: "canary_effect_digest", Expected: c.DeployedDigest, Actual: c.CanaryEffectDigest},
		{Hop: "pointer_digest", Expected: c.LastCanaryPassDigest, Actual: c.PointerDigest},
	}
	v := DeliveryChainVerdict{OK: true}
	for _, h := range hops {
		if h.Expected == "" && h.Actual == "" {
			continue // hop not reached
		}
		if h.Expected != h.Actual {
			v.OK = false
			v.Freeze = true
			v.Violations = append(v.Violations, h)
		}
	}
	return v
}

// --- canary two gates ---------------------------------------------------

type CanaryVerdict struct {
	Verdict  string   `json:"verdict"` // PASS|FAIL|UNKNOWN
	Advance  bool     `json:"advance"`
	Rollback bool     `json:"rollback"`
	Reasons  []string `json:"reasons,omitempty"`
}

type CanaryHealthInput struct {
	Healthy        bool
	FlagReadbackOK bool
	TrueRow        bool
	FatalCount     int
	Digest         string
	DeployedDigest string
}

// JudgeCanaryHealth is the health gate (deployed->enabling): healthy,
// flag readback consistent, true row present, fatal=0, evidence bound
// to the deployed digest. FAIL returns to deployed for a repair
// attempt; it never rolls back and never advances sick.
func JudgeCanaryHealth(in CanaryHealthInput) CanaryVerdict {
	v := CanaryVerdict{Verdict: "PASS", Advance: true}
	if !in.Healthy {
		v.Reasons = append(v.Reasons, "not_healthy")
	}
	if !in.FlagReadbackOK {
		v.Reasons = append(v.Reasons, "flag_readback_mismatch")
	}
	if !in.TrueRow {
		v.Reasons = append(v.Reasons, "no_true_row")
	}
	if in.FatalCount != 0 {
		v.Reasons = append(v.Reasons, "fatal_nonzero")
	}
	if in.Digest == "" || in.Digest != in.DeployedDigest {
		v.Reasons = append(v.Reasons, "digest_mismatch")
	}
	if len(v.Reasons) > 0 {
		v.Verdict = "FAIL"
		v.Advance = false
	}
	return v
}

type CanaryEffectInput struct {
	Verdict        string // observed PASS|FAIL|UNKNOWN
	Digest         string
	DeployedDigest string
	RollbackDigest string // latest canary PASS digest
	HasSuccessor   bool
	SuccessorTTLMS int64
	SuccessorOwner string
}

// JudgeCanaryEffect is the effect gate (canary->done). UNKNOWN
// neither advances nor rolls back and must carry successor+TTL+owner;
// FAIL rolls back to the latest canary PASS digest; evidence bound
// to a different digest is void and re-judged as UNKNOWN.
func JudgeCanaryEffect(in CanaryEffectInput) CanaryVerdict {
	if in.Digest == "" || in.Digest != in.DeployedDigest {
		return CanaryVerdict{Verdict: "UNKNOWN", Reasons: []string{"evidence_void_digest_mismatch"}}
	}
	switch in.Verdict {
	case "PASS":
		return CanaryVerdict{Verdict: "PASS", Advance: true}
	case "FAIL":
		v := CanaryVerdict{Verdict: "FAIL", Rollback: true}
		if in.RollbackDigest == "" {
			v.Reasons = append(v.Reasons, "rollback_digest_missing")
		}
		return v
	default: // UNKNOWN or unrecognised: never advance, never roll back
		v := CanaryVerdict{Verdict: "UNKNOWN"}
		if !in.HasSuccessor {
			v.Reasons = append(v.Reasons, "successor_missing")
		}
		if in.SuccessorTTLMS <= 0 {
			v.Reasons = append(v.Reasons, "successor_ttl_missing")
		}
		if in.SuccessorOwner == "" {
			v.Reasons = append(v.Reasons, "successor_owner_missing")
		}
		return v
	}
}

// --- deploy -> enable claim ---------------------------------------------

const DefaultEnableClaimTTLMS = 30 * 60 * 1000

type DeployClaimInput struct {
	ClaimID      string
	Owner        string
	Epoch        int64
	CurrentEpoch int64
	ExpiresAtMS  int64
	NowMS        int64
	Digest       string
	BuiltDigest  string
	RollbackRef  string
	EnableTTLMS  int64 // 0 = DefaultEnableClaimTTLMS
}

// EnableClaimSpec is the enable claim the deploy transaction must
// create atomically with the deployed transition, so "deployed but
// never enabled" is structurally unreachable.
type EnableClaimSpec struct {
	Kind          string `json:"kind"`
	ParentClaimID string `json:"parent_claim_id"`
	Owner         string `json:"owner"`
	RollbackRef   string `json:"rollback_ref"`
	DeadlineMS    int64  `json:"deadline_ms"`
}

type DeployClaimVerdict struct {
	Allowed     bool             `json:"allowed"`
	Reason      string           `json:"reason,omitempty"`
	EnableClaim *EnableClaimSpec `json:"enable_claim,omitempty"`
}

// JudgeDeployClaim guards built->deployed: a live deploy claim with
// matching fencing epoch, deployed digest == built digest (tag
// references never reach here as digests), rollback_ref present.
// Success constructs the enable claim for the same transaction.
func JudgeDeployClaim(in DeployClaimInput) DeployClaimVerdict {
	deny := func(reason string) DeployClaimVerdict {
		return DeployClaimVerdict{Allowed: false, Reason: reason}
	}
	switch {
	case in.ClaimID == "":
		return deny("no_deploy_claim")
	case in.Owner == "":
		return deny("claim_owner_missing")
	case in.ExpiresAtMS <= in.NowMS:
		return deny("claim_expired")
	case in.Epoch != in.CurrentEpoch:
		return deny("epoch_mismatch")
	case in.Digest == "" || in.Digest != in.BuiltDigest:
		return deny("digest_mismatch")
	case in.RollbackRef == "":
		return deny("rollback_ref_missing")
	}
	ttl := in.EnableTTLMS
	if ttl <= 0 {
		ttl = DefaultEnableClaimTTLMS
	}
	return DeployClaimVerdict{Allowed: true, EnableClaim: &EnableClaimSpec{
		Kind: "enable", ParentClaimID: in.ClaimID, Owner: in.Owner,
		RollbackRef: in.RollbackRef, DeadlineMS: in.NowMS + ttl,
	}}
}

// --- combination gate eject ---------------------------------------------

type TrainMember struct {
	ChangeID    string
	IntentAtMS  int64
	EjectCount  int
	FailureKind string // ""|single|conflict|environment
}

type EjectVerdict struct {
	Ejected       []string         `json:"ejected,omitempty"`
	Remaining     []string         `json:"remaining,omitempty"`
	RetrySame     bool             `json:"retry_same"`
	CountsAsEject bool             `json:"counts_as_eject"`
	RCARequired   bool             `json:"rca_required"`
	IntentAtMS    map[string]int64 `json:"intent_at_ms"`
	EjectCounts   map[string]int   `json:"eject_counts"`
}

// JudgeTrainEject decides a red combination gate: single/conflict
// failures eject only those changes (back to queued with evidence),
// the rest regroup and continue in the same train; environment red
// retries as-is and counts as neither attempt nor eject. Eject never
// resets intent_at (age clock). Eject count reaching 3 for a member,
// or a same-type streak of 3, requires an RCA incident.
// sameTypeEjectStreak is the caller's count of consecutive same-type
// ejects already recorded for this train/change set.
func JudgeTrainEject(members []TrainMember, sameTypeEjectStreak int) EjectVerdict {
	v := EjectVerdict{IntentAtMS: map[string]int64{}, EjectCounts: map[string]int{}}
	for _, m := range members {
		v.IntentAtMS[m.ChangeID] = m.IntentAtMS
		v.EjectCounts[m.ChangeID] = m.EjectCount
		switch m.FailureKind {
		case "single", "conflict":
			v.Ejected = append(v.Ejected, m.ChangeID)
			v.CountsAsEject = true
			v.EjectCounts[m.ChangeID] = m.EjectCount + 1
			if v.EjectCounts[m.ChangeID] >= 3 {
				v.RCARequired = true
			}
		case "environment":
			v.RetrySame = true
			v.Remaining = append(v.Remaining, m.ChangeID)
		default:
			v.Remaining = append(v.Remaining, m.ChangeID)
		}
	}
	if sameTypeEjectStreak >= 3 && len(v.Ejected) > 0 {
		v.RCARequired = true
	}
	return v
}
