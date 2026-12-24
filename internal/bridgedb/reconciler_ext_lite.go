package bridgedb

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// K-G reconciler-ext-lite (taskbook-B6 remaining surface, lite): pure
// judgement kernels for git/deploy reconciliation (task 1 items 2-3),
// pool-collapse grading (task 3) and rescue checkpoint validation
// (task 4). No tables, no flags, no DB writes, no events: callers feed
// observed inputs and act on findings. Missing input is UNKNOWN with a
// reason code, never filled with 0 and never PASS. Thresholds are
// caller-supplied; no machine-count cap is hardcoded here. Detector
// output carries no root_cause/confidence.

type ExtLiteFinding struct {
	Kind       string `json:"kind"`
	Subject    string `json:"subject,omitempty"`
	Detail     string `json:"detail,omitempty"`
	Owner      string `json:"owner,omitempty"`
	Severity   string `json:"severity,omitempty"` // P0|P1|UNKNOWN
	ReasonCode string `json:"reason_code,omitempty"`
}

func extLiteUnknown(subject, reason string) ExtLiteFinding {
	return ExtLiteFinding{Kind: "unknown", Subject: subject, Severity: "UNKNOWN", ReasonCode: reason}
}

// ---- 1. git / deploy reconciliation ----

type ExtLiteAncestry string

const (
	ExtLiteAncestryUnknown          ExtLiteAncestry = "unknown"
	ExtLiteAncestryHeadContainsBase ExtLiteAncestry = "head_contains_base"
	ExtLiteAncestryHeadBehindBase   ExtLiteAncestry = "head_behind_base"
	ExtLiteAncestryEqual            ExtLiteAncestry = "equal"
	ExtLiteAncestryDiverged         ExtLiteAncestry = "diverged"
)

type ExtLiteChangeInput struct {
	ChangeID              string
	HeadSHA               string
	BaseSHA               string
	Ancestry              ExtLiteAncestry // head vs base, from caller's git probe
	LandedTreeHash        string
	GateTreeHash          string
	Branch                string
	Merged                bool
	BranchDeleted         bool
	MergedAtMs            int64
	TrainCandidate        bool
	TrainCandidateSinceMs int64
}

type ExtLiteDeployInput struct {
	Deployed              bool
	DeployDigest          string
	LastCanaryPassDigest  string
	EnableClaimID         string
	EnableClaimOwner      string
	EnableClaimDeadlineMs int64
}

type ExtLiteGitDeployInput struct {
	NowMs                int64
	MergedBranchMaxAgeMs int64 // caller threshold, <=0 = missing
	TrainCandidateTTLMs  int64 // caller threshold, <=0 = missing
	Changes              []ExtLiteChangeInput
	Deploy               ExtLiteDeployInput
}

// JudgeGitDeployLite names diverged heads (incident, never auto-merge),
// tree-hash mismatches, stale merged branches, zombie train candidates,
// deployed-without-enable-claim, expired enable claims (P0 + owner) and
// deploy-pointer vs last canary PASS digest mismatches.
func JudgeGitDeployLite(in ExtLiteGitDeployInput) []ExtLiteFinding {
	var out []ExtLiteFinding
	for _, c := range in.Changes {
		subj := c.ChangeID
		if subj == "" {
			subj = c.Branch
		}
		switch {
		case strings.TrimSpace(c.HeadSHA) == "" || strings.TrimSpace(c.BaseSHA) == "" ||
			c.Ancestry == "" || c.Ancestry == ExtLiteAncestryUnknown:
			out = append(out, extLiteUnknown(subj, "missing_ancestry"))
		case c.Ancestry == ExtLiteAncestryDiverged:
			out = append(out, ExtLiteFinding{Kind: "git_diverged_incident", Subject: subj, Severity: "P1",
				Detail: fmt.Sprintf("head %s diverged from base %s; incident, no auto-merge", c.HeadSHA, c.BaseSHA)})
		}
		switch {
		case strings.TrimSpace(c.LandedTreeHash) == "" || strings.TrimSpace(c.GateTreeHash) == "":
			out = append(out, extLiteUnknown(subj, "missing_tree_hash"))
		case c.LandedTreeHash != c.GateTreeHash:
			out = append(out, ExtLiteFinding{Kind: "tree_hash_mismatch", Subject: subj, Severity: "P1",
				Detail: fmt.Sprintf("landed.tree_hash %s != gate.tree_hash %s", c.LandedTreeHash, c.GateTreeHash)})
		}
		if c.Merged && !c.BranchDeleted {
			switch {
			case c.MergedAtMs <= 0:
				out = append(out, extLiteUnknown(subj, "missing_merged_at"))
			case in.MergedBranchMaxAgeMs <= 0:
				out = append(out, extLiteUnknown(subj, "missing_threshold"))
			case in.NowMs <= 0:
				out = append(out, extLiteUnknown(subj, "missing_now"))
			case in.NowMs-c.MergedAtMs > in.MergedBranchMaxAgeMs:
				out = append(out, ExtLiteFinding{Kind: "merged_branch_stale", Subject: subj, Severity: "P1",
					Detail: fmt.Sprintf("branch %s merged %dms ago, not deleted", c.Branch, in.NowMs-c.MergedAtMs)})
			}
		}
		if c.TrainCandidate {
			switch {
			case c.TrainCandidateSinceMs <= 0:
				out = append(out, extLiteUnknown(subj, "missing_train_candidate_since"))
			case in.TrainCandidateTTLMs <= 0:
				out = append(out, extLiteUnknown(subj, "missing_threshold"))
			case in.NowMs <= 0:
				out = append(out, extLiteUnknown(subj, "missing_now"))
			case in.NowMs-c.TrainCandidateSinceMs > in.TrainCandidateTTLMs:
				out = append(out, ExtLiteFinding{Kind: "train_candidate_zombie", Subject: subj, Severity: "P1",
					Detail: fmt.Sprintf("train-candidate age %dms exceeds TTL %dms", in.NowMs-c.TrainCandidateSinceMs, in.TrainCandidateTTLMs)})
			}
		}
	}
	d := in.Deploy
	if d.Deployed {
		switch {
		case strings.TrimSpace(d.DeployDigest) == "" || strings.TrimSpace(d.LastCanaryPassDigest) == "":
			out = append(out, extLiteUnknown("deploy", "missing_digest"))
		case d.DeployDigest != d.LastCanaryPassDigest:
			out = append(out, ExtLiteFinding{Kind: "deploy_digest_mismatch", Subject: "deploy", Severity: "P0",
				Detail: fmt.Sprintf("deploy pointer digest %s != last canary PASS digest %s", d.DeployDigest, d.LastCanaryPassDigest)})
		}
		switch {
		case strings.TrimSpace(d.EnableClaimID) == "":
			out = append(out, ExtLiteFinding{Kind: "deployed_no_enable_claim", Subject: "deploy", Severity: "P0",
				Detail: "deployed without enable claim (deployed but never enabled)"})
		case d.EnableClaimDeadlineMs <= 0:
			out = append(out, extLiteUnknown("deploy", "missing_claim_deadline"))
		case in.NowMs <= 0:
			out = append(out, extLiteUnknown("deploy", "missing_now"))
		case in.NowMs > d.EnableClaimDeadlineMs:
			f := ExtLiteFinding{Kind: "enable_claim_expired_p0", Subject: d.EnableClaimID, Severity: "P0",
				Owner: d.EnableClaimOwner, Detail: "enable claim expired, escalate P0"}
			if strings.TrimSpace(d.EnableClaimOwner) == "" {
				f.ReasonCode = "missing_claim_owner"
			}
			out = append(out, f)
		}
	}
	return out
}

// ---- 2. pool-collapse grading ----

// ExtLitePoolSignals: nil pointer = signal not observed (UNKNOWN),
// never read as 0. CountsConsistent=false means per-pool counts from
// independent sources disagree: the pool is UNKNOWN, not zero.
type ExtLitePoolSignals struct {
	Pool              string
	Registered        *int
	HeartbeatAlive    *int
	SpawnAttempts     *int
	SpawnFailures     *int
	RelayAgents       *int
	TranscriptGrowing *bool // dual-snapshot byte growth
	CountsConsistent  *bool
}

type ExtLitePoolThresholds struct {
	SpawnFailureRate float64 // caller-measured, (0,1]; else UNKNOWN
	MinSignals       int     // dead signals required; hard floor 2 (single signal never = collapse)
}

type ExtLitePoolInput struct {
	Pools                        []ExtLitePoolSignals
	Thresholds                   ExtLitePoolThresholds
	ExistingIncidentFingerprints []string
}

type ExtLitePoolVerdict struct {
	Level               string // ok|degraded|freeze_new_claim|parked_intent_only|unknown
	DeadPools           []string
	UnknownPools        []string
	Findings            []ExtLiteFinding
	IncidentFingerprint string
	CreateIncident      bool // false when fingerprint already has an incident (dedup)
}

// JudgePoolCollapseLite grades collapse from multiple signals
// (registry/heartbeat, spawn failure rate, relay agents, transcript
// dual snapshot). One pool dead = degraded, multiple = freeze new
// claims, all dead = parked intent only. Detection only; disposition
// (stop claims, successor) belongs to the caller/reconciler.
func JudgePoolCollapseLite(in ExtLitePoolInput) ExtLitePoolVerdict {
	v := ExtLitePoolVerdict{Level: "unknown"}
	if len(in.Pools) == 0 {
		v.Findings = append(v.Findings, extLiteUnknown("pool", "missing_pools"))
		return v
	}
	if in.Thresholds.SpawnFailureRate <= 0 || in.Thresholds.SpawnFailureRate > 1 || in.Thresholds.MinSignals <= 0 {
		v.Findings = append(v.Findings, extLiteUnknown("pool", "missing_threshold"))
		return v
	}
	minSignals := in.Thresholds.MinSignals
	if minSignals < 2 {
		minSignals = 2
	}
	for _, p := range in.Pools {
		if p.CountsConsistent != nil && !*p.CountsConsistent {
			v.UnknownPools = append(v.UnknownPools, p.Pool)
			v.Findings = append(v.Findings, ExtLiteFinding{Kind: "pool_count_inconsistent", Subject: p.Pool,
				Severity: "UNKNOWN", ReasonCode: "count_inconsistent",
				Detail: "per-pool counts disagree across sources; UNKNOWN, not 0"})
			continue
		}
		dead, alive := 0, 0
		// registry / heartbeat
		if p.Registered != nil && p.HeartbeatAlive != nil {
			if *p.HeartbeatAlive > 0 {
				alive++
			} else {
				dead++
			}
		}
		// spawn failure rate (attempts=0 is no data, not a 0 rate)
		if p.SpawnAttempts != nil && p.SpawnFailures != nil && *p.SpawnAttempts > 0 {
			if float64(*p.SpawnFailures)/float64(*p.SpawnAttempts) >= in.Thresholds.SpawnFailureRate {
				dead++
			} else {
				alive++
			}
		}
		// relay agents
		if p.RelayAgents != nil {
			if *p.RelayAgents > 0 {
				alive++
			} else {
				dead++
			}
		}
		// transcript dual snapshot
		if p.TranscriptGrowing != nil {
			if *p.TranscriptGrowing {
				alive++
			} else {
				dead++
			}
		}
		switch {
		case dead >= minSignals && alive == 0:
			v.DeadPools = append(v.DeadPools, p.Pool)
			v.Findings = append(v.Findings, ExtLiteFinding{Kind: "pool_down", Subject: p.Pool, Severity: "P0",
				Detail: fmt.Sprintf("%d dead signals, 0 alive", dead)})
		case dead >= minSignals && alive > 0:
			v.UnknownPools = append(v.UnknownPools, p.Pool)
			v.Findings = append(v.Findings, ExtLiteFinding{Kind: "pool_signals_conflicting", Subject: p.Pool,
				Severity: "UNKNOWN", ReasonCode: "conflicting_signals",
				Detail: fmt.Sprintf("%d dead vs %d alive signals", dead, alive)})
		case alive == 0:
			v.UnknownPools = append(v.UnknownPools, p.Pool)
			v.Findings = append(v.Findings, extLiteUnknown(p.Pool, "insufficient_signals"))
		}
	}
	sort.Strings(v.DeadPools)
	sort.Strings(v.UnknownPools)
	switch {
	case len(v.DeadPools) == len(in.Pools):
		v.Level = "parked_intent_only"
	case len(v.DeadPools) >= 2:
		v.Level = "freeze_new_claim"
	case len(v.DeadPools) == 1:
		v.Level = "degraded"
	case len(v.UnknownPools) > 0:
		v.Level = "unknown"
	default:
		v.Level = "ok"
	}
	if len(v.DeadPools) > 0 {
		sum := sha256.Sum256([]byte(v.Level + "|" + strings.Join(v.DeadPools, ",")))
		v.IncidentFingerprint = hex.EncodeToString(sum[:])[:16]
		v.CreateIncident = true
		for _, fp := range in.ExistingIncidentFingerprints {
			if fp == v.IncidentFingerprint {
				v.CreateIncident = false
			}
		}
	}
	return v
}

// ---- 3. rescue checkpoint ----

type ExtLiteSideEffect struct {
	Name   string
	Status string // done|unknown, per item
}

type ExtLiteCheckpoint struct {
	HeadSHA           string
	Completed         []string
	Excluded          []string
	HypothesisNext    string
	FailurePacketHash string
	InputPacketHash   string
	InputDelta        string
	LastHandleEventID string
	Seq               int64 // monotonic
	PrevSeq           int64 // 0 = first checkpoint
	SideEffects       []ExtLiteSideEffect
	Body              string // summary text scanned for credentials
}

type ExtLiteVerdict struct {
	OK       bool
	Missing  []string
	Findings []ExtLiteFinding
}

var (
	extLiteCredAssignRe = regexp.MustCompile(`(?i)(api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|private[_-]?key)\s*[:=]\s*(\S+)`)
	extLiteCredTokenRe  = regexp.MustCompile(`(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)`)
	extLiteBearerRe     = regexp.MustCompile(`(?i)bearer\s+([A-Za-z0-9._-]{12,})`)
)

func extLiteScanCredentials(text string) bool {
	for _, m := range extLiteCredAssignRe.FindAllStringSubmatch(text, -1) {
		val := strings.Trim(m[2], `"'`)
		if strings.HasPrefix(val, "cred://") || val == "***" || strings.HasPrefix(val, "<") {
			continue // reference / redaction, not plaintext
		}
		return true
	}
	if extLiteCredTokenRe.MatchString(text) {
		return true
	}
	for _, m := range extLiteBearerRe.FindAllStringSubmatch(text, -1) {
		if !strings.HasPrefix(m[1], "cred://") {
			return true
		}
	}
	return false
}

// ValidateCheckpointLite checks the checkpoint minimum set and refuses
// packaging when a credential scan hits (cred_ref only, no plaintext).
func ValidateCheckpointLite(cp ExtLiteCheckpoint) ExtLiteVerdict {
	v := ExtLiteVerdict{OK: true}
	miss := func(name string) {
		v.OK = false
		v.Missing = append(v.Missing, name)
	}
	if strings.TrimSpace(cp.HeadSHA) == "" {
		miss("head_sha")
	}
	if len(cp.Completed) == 0 {
		miss("completed")
	}
	if len(cp.Excluded) == 0 {
		miss("excluded")
	}
	if strings.TrimSpace(cp.HypothesisNext) == "" {
		miss("hypothesis_next")
	}
	if strings.TrimSpace(cp.FailurePacketHash) == "" {
		miss("failure_packet_hash")
	}
	if strings.TrimSpace(cp.InputPacketHash) == "" {
		miss("input_packet_hash")
	}
	if strings.TrimSpace(cp.InputDelta) == "" {
		miss("input_delta")
	}
	if strings.TrimSpace(cp.LastHandleEventID) == "" {
		miss("last_handle_event_id")
	}
	if cp.Seq <= 0 {
		miss("seq")
	} else if cp.PrevSeq > 0 && cp.Seq <= cp.PrevSeq {
		miss("seq_not_monotonic")
	}
	if len(cp.SideEffects) == 0 {
		miss("side_effects")
	}
	for _, se := range cp.SideEffects {
		if se.Status != "done" && se.Status != "unknown" {
			miss("side_effect_status:" + se.Name)
		}
	}
	scan := strings.Join(append([]string{cp.Body, cp.HypothesisNext, cp.InputDelta},
		append(cp.Completed, cp.Excluded...)...), "\n")
	if extLiteScanCredentials(scan) {
		v.OK = false
		v.Findings = append(v.Findings, ExtLiteFinding{Kind: "credential_in_checkpoint", Severity: "P0",
			Detail: "credential scan hit; refuse packaging, cred_ref only"})
	}
	return v
}

// JudgeParkTransitionLite: running->parked requires checkpoint_ref and
// a wake condition, otherwise the transition is refused.
func JudgeParkTransitionLite(checkpointRef, wakeCondition string) ExtLiteVerdict {
	v := ExtLiteVerdict{OK: true}
	if strings.TrimSpace(checkpointRef) == "" {
		v.OK = false
		v.Missing = append(v.Missing, "checkpoint_ref")
	}
	if strings.TrimSpace(wakeCondition) == "" {
		v.OK = false
		v.Missing = append(v.Missing, "wake_condition")
	}
	return v
}

// JudgeSalvageLite: rescue overrunning its budget names salvage_gap
// explicitly (fall back to last periodic checkpoint, gap is not hidden).
func JudgeSalvageLite(startMs, nowMs, budgetMs int64, completed bool) []ExtLiteFinding {
	if completed {
		return nil
	}
	if startMs <= 0 || nowMs <= 0 || budgetMs <= 0 {
		return []ExtLiteFinding{extLiteUnknown("salvage", "missing_salvage_input")}
	}
	if nowMs-startMs > budgetMs {
		return []ExtLiteFinding{{Kind: "salvage_gap", Subject: "salvage", Severity: "P1",
			Detail: fmt.Sprintf("rescue took %dms over budget %dms; use last periodic checkpoint, gap explicit", nowMs-startMs, budgetMs)}}
	}
	return nil
}

type ExtLiteSuccessorShape struct {
	PrevDedupKey     string
	NewDedupKey      string
	PrevAttemptNo    int
	NewAttemptNo     int
	Delta            string
	FailurePacketRef string
}

// ValidateSuccessorShapeLite is the pure same-shape check: dedup_key
// unchanged, attempt_no+1, delta required (no identical re-dispatch).
// It does not redefine successor creation: the DB path stays
// Store.CreateSuccessor (claim_successor.go), which already enforces
// delta+failure packet; callers run this check before invoking it.
func ValidateSuccessorShapeLite(s ExtLiteSuccessorShape) ExtLiteVerdict {
	v := ExtLiteVerdict{OK: true}
	miss := func(name string) {
		v.OK = false
		v.Missing = append(v.Missing, name)
	}
	if strings.TrimSpace(s.PrevDedupKey) == "" || s.NewDedupKey != s.PrevDedupKey {
		miss("dedup_key_unchanged")
	}
	if s.NewAttemptNo != s.PrevAttemptNo+1 {
		miss("attempt_no_plus_one")
	}
	if strings.TrimSpace(s.Delta) == "" {
		miss("delta")
	}
	if strings.TrimSpace(s.FailurePacketRef) == "" {
		miss("failure_packet_ref")
	}
	return v
}
