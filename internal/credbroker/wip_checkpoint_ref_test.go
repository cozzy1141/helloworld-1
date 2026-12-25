package credbroker

import "testing"

// WIP checkpoint early-push: cmd/acp-remote pushes refs/heads/wip/<id>
// (id = BRIDGE_LANE_ID > trace > sid, sanitized). The broker must admit
// exactly the capability's own wip ref and nothing else in wip/*.
func TestWipCheckpointOwnRefAllowed(t *testing.T) {
	s := newTestStore(t)
	tok, _ := issue(t, s, IssueInput{Trace: "tr-1", Session: "sid-1", Lane: "lane-ckpt-1"})
	for _, ref := range []string{
		"refs/heads/wip/lane-ckpt-1", // lane identity (checkpoint primary)
		"refs/heads/wip/tr-1",        // trace fallback identity
		"refs/heads/wip/sid-1",       // session fallback identity
		"refs/heads/fix/topic-20261225",
		"refs/heads/feat/topic-20261225",
	} {
		if _, d := s.Authorize(tok, "git/test", "acme/demo", OpPush, ref); d != nil {
			t.Errorf("push %s denied: %v", ref, d)
		}
	}
}

func TestWipCheckpointTraceSanitized(t *testing.T) {
	s := newTestStore(t)
	// Checkpoint sanitize: "trace/a b" -> "trace-a-b" (session_checkpoint.go).
	tok, _ := issue(t, s, IssueInput{Trace: "trace/a b"})
	if _, d := s.Authorize(tok, "git/test", "acme/demo", OpPush, "refs/heads/wip/trace-a-b"); d != nil {
		t.Fatalf("own sanitized trace wip denied: %v", d)
	}
}

func TestWipCheckpointForeignAndProtectedDenied(t *testing.T) {
	s := newTestStore(t)
	tok, _ := issue(t, s, IssueInput{Trace: "tr-1", Session: "sid-1", Lane: "lane-ckpt-1"})
	for _, ref := range []string{
		"refs/heads/wip/lane-other",        // another session's wip
		"refs/heads/wip/lane-ckpt-1/extra", // subpath under own wip
		"refs/heads/wip/lane-ckpt-12",      // prefix extension
		"refs/heads/wip/*",
		"refs/heads/wip/",
		"refs/heads/wip",
		"refs/heads/main",
		"refs/heads/master",
		"refs/heads/beta",
		"refs/heads/crawl/full-20261126",
	} {
		if _, d := s.Authorize(tok, "git/test", "acme/demo", OpPush, ref); d == nil {
			t.Errorf("push %s allowed, want denial", ref)
		}
	}
}

func TestWipCheckpointNoIdentityFailsClosed(t *testing.T) {
	s := newTestStore(t)
	tok, _ := issue(t, s, IssueInput{})
	// Checkpoint falls back to wip/unknown; a shared anonymous ref must
	// never be writable by every identity-less capability.
	if _, d := s.Authorize(tok, "git/test", "acme/demo", OpPush, "refs/heads/wip/unknown"); d == nil {
		t.Fatal("wip/unknown allowed for identity-less capability")
	}
}

func TestWipCheckpointFetchOnlyAndDeleteDenied(t *testing.T) {
	s := newTestStore(t)
	tok, cap := issue(t, s, IssueInput{Lane: "lane-ckpt-1", Grants: []Grant{{
		Entry: "git/test", Ops: []string{OpFetch},
		RefAllow: []string{"refs/heads/fix/*"},
	}}})
	if _, d := s.Authorize(tok, "git/test", "acme/demo", OpPush, "refs/heads/wip/lane-ckpt-1"); d == nil || d.Code != CodeOpNotAuthorized {
		t.Fatalf("fetch-only wip push denial = %v", d)
	}
	// Deleting even one's own wip stays closed (retention is control-plane).
	if d := cap.checkDeleteGrant("git/test", "refs/heads/wip/lane-ckpt-1"); d == nil {
		t.Fatal("own wip delete allowed by checkDeleteGrant")
	}
	s2 := newTestStore(t)
	tok2, _ := issue(t, s2, IssueInput{Lane: "lane-ckpt-1"})
	if _, d := s2.AuthorizePush(tok2, "git/test", "acme/demo", "refs/heads/wip/lane-ckpt-1", true); d == nil {
		t.Fatal("AuthorizePush admitted own-wip deletion")
	}
}

func TestWipCheckpointRefDenyWins(t *testing.T) {
	s := newTestStore(t)
	g := DefaultGrants("git/test")
	g[0].RefDeny = append(g[0].RefDeny, "refs/heads/wip/*")
	tok, _ := issue(t, s, IssueInput{Lane: "lane-ckpt-1", Grants: g})
	if _, d := s.Authorize(tok, "git/test", "acme/demo", OpPush, "refs/heads/wip/lane-ckpt-1"); d == nil {
		t.Fatal("ref_deny wip/* did not override own-wip allowance")
	}
}

func TestWipPatternGrantStillRejectedAtIssue(t *testing.T) {
	s := newTestStore(t)
	// The allowance is implicit and identity-bound; an explicit wip/*
	// (or foreign wip) pattern in ref_allow must stay outside the ceiling.
	for _, pat := range []string{"refs/heads/wip/*", "refs/heads/wip/lane-other"} {
		_, _, err := s.Issue(IssueInput{Lane: "lane-ckpt-1", Repo: "acme/demo", Grants: []Grant{{
			Entry: "git/test", Ops: []string{OpFetch, OpPush}, RefAllow: []string{pat},
		}}})
		if err == nil {
			t.Errorf("Issue with ref_allow %q succeeded, want rejection", pat)
		}
	}
}
