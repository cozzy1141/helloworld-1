package credtools

import "testing"

func xrepoSelf() CapabilitySelf {
	return CapabilitySelf{Kind: "git", Repo: "stickland1101/bridge", Status: "active",
		Grants: []CapabilitySelfGrant{{Entry: "github/bridge", Ops: []string{"fetch", "push"}, RefAllow: []string{"refs/heads/fix/*"}}}}
}

func TestCrossRepoAuditReadAllowedWriteDenied(t *testing.T) {
	for _, op := range []string{"fetch", "clone", "ls-remote", "read", "audit"} {
		v := CheckCrossRepoAudit(xrepoSelf(), CrossRepoAuditWant{HomeRepo: "stickland1101/bridge", TargetRepo: "stickland1101/okx", Op: op})
		if !v.Allowed || !v.CrossRepo || !v.ReadOnly {
			t.Fatalf("op %s: %+v", op, v)
		}
	}
	for _, op := range []string{"push", "merge", "delete", "force", "write"} {
		v := CheckCrossRepoAudit(xrepoSelf(), CrossRepoAuditWant{HomeRepo: "stickland1101/bridge.git", TargetRepo: "stickland1101/okx", Op: op})
		if v.Allowed || len(v.Reasons) == 0 || v.Reasons[0] != ReasonCrossRepoWriteDenied {
			t.Fatalf("op %s: %+v", op, v)
		}
	}
}

func TestCrossRepoAuditFailClosed(t *testing.T) {
	// unknown op
	v := CheckCrossRepoAudit(xrepoSelf(), CrossRepoAuditWant{HomeRepo: "stickland1101/bridge", TargetRepo: "stickland1101/okx", Op: "teleport"})
	if v.Allowed {
		t.Fatalf("unknown op allowed: %+v", v)
	}
	// no read grant -> cross read denied
	s := xrepoSelf()
	s.Grants[0].Ops = []string{"push"}
	v = CheckCrossRepoAudit(s, CrossRepoAuditWant{HomeRepo: "stickland1101/bridge", TargetRepo: "stickland1101/okx", Op: "fetch"})
	if v.Allowed {
		t.Fatalf("no read grant allowed: %+v", v)
	}
	// unbound self / inactive reuse capcheck reasons
	s = xrepoSelf()
	s.Repo = "*"
	v = CheckCrossRepoAudit(s, CrossRepoAuditWant{HomeRepo: "stickland1101/bridge", TargetRepo: "stickland1101/okx", Op: "fetch"})
	if v.Allowed || len(v.Reasons) == 0 {
		t.Fatalf("wildcard allowed: %+v", v)
	}
	// same repo write covered by grant op
	v = CheckCrossRepoAudit(xrepoSelf(), CrossRepoAuditWant{HomeRepo: "stickland1101/bridge", TargetRepo: "Stickland1101/Bridge.git", Op: "push"})
	if !v.Allowed || v.CrossRepo {
		t.Fatalf("same repo push: %+v", v)
	}
	// empty target denied
	v = CheckCrossRepoAudit(xrepoSelf(), CrossRepoAuditWant{HomeRepo: "stickland1101/bridge", Op: "fetch"})
	if v.Allowed {
		t.Fatalf("empty target allowed: %+v", v)
	}
}
