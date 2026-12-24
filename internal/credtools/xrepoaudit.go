package credtools

import "strings"

// Cross-repo audit scope (§1.1 slice): a session bound to its home repo may
// audit another repo read-only, but write ops never widen across repos.
// Reuses CheckGrantBinding (capcheck) for kind/status/home binding instead
// of re-judging; this file only adds target/op classification, fail-closed.

const (
	ReasonCrossRepoWriteDenied = "cross_repo_write_denied"
	ReasonCrossRepoNoReadGrant = "cross_repo_no_read_grant"
	ReasonUnknownOp            = "unknown_op"
	ReasonTargetUnbound        = "target_unbound"
)

var crossRepoReadOps = map[string]bool{"fetch": true, "clone": true, "ls-remote": true, "read": true, "audit": true}
var crossRepoWriteOps = map[string]bool{"push": true, "merge": true, "delete": true, "force": true, "write": true}

type CrossRepoAuditWant struct {
	HomeRepo   string
	TargetRepo string
	Op         string
}

type CrossRepoAuditVerdict struct {
	Allowed   bool     `json:"allowed"`
	CrossRepo bool     `json:"cross_repo"`
	ReadOnly  bool     `json:"read_only"`
	Reasons   []string `json:"reasons"`
	HomeRepo  string   `json:"home_repo"`
	Target    string   `json:"target_repo"`
	Op        string   `json:"op"`
}

func CheckCrossRepoAudit(self CapabilitySelf, want CrossRepoAuditWant) CrossRepoAuditVerdict {
	op := strings.ToLower(strings.TrimSpace(want.Op))
	v := CrossRepoAuditVerdict{Reasons: []string{}, HomeRepo: want.HomeRepo, Target: want.TargetRepo, Op: op}
	// Home binding via capcheck verdict (kind/status/unbound/mismatch).
	home := CheckGrantBinding(self, GrantBindingWant{Repo: want.HomeRepo})
	// Workdir/folder not asserted here; only binding reasons gate audit.
	for _, r := range home.Reasons {
		if r != ReasonUnknownWorkdir && r != ReasonFolderMismatch {
			v.Reasons = append(v.Reasons, r)
		}
	}
	if len(v.Reasons) > 0 {
		return v
	}
	target, ok := normalizeCapabilityRepo(want.TargetRepo)
	if !ok {
		v.Reasons = append(v.Reasons, ReasonTargetUnbound)
		return v
	}
	homeRepo, _ := normalizeCapabilityRepo(self.Repo)
	v.CrossRepo = target != homeRepo
	v.ReadOnly = crossRepoReadOps[op]
	if !v.ReadOnly && !crossRepoWriteOps[op] {
		v.Reasons = append(v.Reasons, ReasonUnknownOp)
		return v
	}
	if !v.CrossRepo {
		// Same repo: op must be covered by a grant (capcheck probe).
		probe := CheckGrantBinding(self, GrantBindingWant{Repo: want.HomeRepo, Op: op})
		blocked := false
		for _, r := range probe.Reasons {
			if r != ReasonUnknownWorkdir && r != ReasonFolderMismatch {
				v.Reasons = append(v.Reasons, r)
				blocked = true
			}
		}
		v.Allowed = !blocked
		return v
	}
	if crossRepoWriteOps[op] {
		v.Reasons = append(v.Reasons, ReasonCrossRepoWriteDenied)
		return v
	}
	// Cross-repo read requires an existing read grant; audit scope does not
	// mint authority the capability never had.
	for _, g := range self.Grants {
		for _, gop := range g.Ops {
			if crossRepoReadOps[strings.ToLower(gop)] {
				v.Allowed = true
				return v
			}
		}
	}
	v.Reasons = append(v.Reasons, ReasonCrossRepoNoReadGrant)
	return v
}
