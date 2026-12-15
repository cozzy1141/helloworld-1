package credbroker

import (
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
)

// The investigate/* lane prefix joins fix/* and feat/* in the two default
// sync points: DefaultGrants (capability declaration default) and the git
// entry policy default in normalizePolicy. They must stay identical, and the
// expansion must not weaken any other gate: main stays protected, force and
// delete stay off, and refs outside the allow set stay scope-exceeded (403).

func TestDefaultRefAllowSyncIncludesInvestigate(t *testing.T) {
	grants := DefaultGrants("git/test")
	if len(grants) != 1 {
		t.Fatalf("DefaultGrants returned %d grants, want 1", len(grants))
	}
	g := grants[0]
	want := []string{"refs/heads/fix/*", "refs/heads/feat/*", "refs/heads/investigate/*"}
	if !reflect.DeepEqual(g.RefAllow, want) {
		t.Fatalf("DefaultGrants RefAllow = %v, want %v", g.RefAllow, want)
	}
	if g.Force || g.Delete {
		t.Fatalf("default grant must never allow force/delete: %+v", g)
	}
	for _, protected := range []string{"refs/heads/main", "refs/heads/master", "refs/heads/beta"} {
		found := false
		for _, d := range g.RefDeny {
			if d == protected {
				found = true
			}
		}
		if !found {
			t.Fatalf("default grant RefDeny missing %q: %v", protected, g.RefDeny)
		}
	}

	// Entry-policy default (empty policy on a git entry) must be the same set.
	pol, err := normalizePolicy(KindGit, "git/test", KeyPolicy{})
	if err != nil {
		t.Fatalf("normalizePolicy default: %v", err)
	}
	if !reflect.DeepEqual(pol.Refs, g.RefAllow) {
		t.Fatalf("entry policy default Refs = %v, want sync with DefaultGrants %v", pol.Refs, g.RefAllow)
	}

	// A lease declaration naming investigate/* validates against a
	// default-policy entry (single-segment prefix shape, no protected ref).
	spec := leaseTestSpec()
	spec.Grants[0].RefAllow = []string{"refs/heads/investigate/*"}
	entries := map[string]Entry{"git/test": {Name: "git/test", Kind: KindGit}}
	if err := spec.Validate(entries); err != nil {
		t.Fatalf("lease declaration with investigate/* must validate: %v", err)
	}
}

func TestDefaultGrantsAuthorizeInvestigateAndDenials(t *testing.T) {
	s := newTestStore(t)
	tok, _ := issue(t, s, IssueInput{Trace: "tr-inv", Repo: "acme/demo", Grants: DefaultGrants("git/test")})

	cases := []struct {
		name string
		ref  string
		code DenialCode // "" means allow
	}{
		{"investigate lane branch", "refs/heads/investigate/newapi-gap16-split-20261215", ""},
		{"investigate nested branch", "refs/heads/investigate/team/topic", ""},
		{"fix still allowed", "refs/heads/fix/x", ""},
		{"feat still allowed", "refs/heads/feat/x", ""},
		{"main direct push", "refs/heads/main", CodeProtectedRef},
		{"master direct push", "refs/heads/master", CodeProtectedRef},
		{"beta direct push", "refs/heads/beta", CodeProtectedRef},
		{"scope outside allow", "refs/heads/release/x", CodeScopeExceeded},
		{"bare investigate prefix", "refs/heads/investigate", CodeScopeExceeded},
		{"crawl not in default allow", "refs/heads/crawl/x", CodeScopeExceeded},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, d := s.Authorize(tok, "git/test", "acme/demo", OpPush, tc.ref)
			if tc.code == "" {
				if d != nil {
					t.Fatalf("push %s must be allowed, got %+v", tc.ref, d)
				}
				return
			}
			if d == nil || d.Code != tc.code {
				t.Fatalf("push %s denial = %+v, want code %s", tc.ref, d, tc.code)
			}
			if got := statusFor(d.Code); got != http.StatusForbidden {
				t.Fatalf("push %s denial status = %d, want 403", tc.ref, got)
			}
		})
	}
}

// TestCheckGrantInvestigateAgainstEntryPolicies pins the entry ceiling: a
// default-policy entry admits an investigate/* grant, an explicitly scoped
// entry without investigate/* still refuses it (scope-exceeded), and a ref
// outside every policy stays refused.
func TestCheckGrantInvestigateAgainstEntryPolicies(t *testing.T) {
	f := newKeyFixture(t)

	// Entry created with an empty policy gets the normalizePolicy default,
	// which now includes investigate/*.
	f.put(KeyInput{Name: "git/github", Kind: KindGit, Secret: "ghs_investigate_fake_0123456789"})
	invGrant := Grant{Entry: "git/github", Ops: []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/investigate/*"}}
	if err := f.ks.CheckGrant("git/github", KindGit, "stickland1101/bridge.git", invGrant); err != nil {
		t.Fatalf("investigate grant against default entry policy must pass: %v", err)
	}
	outGrant := Grant{Entry: "git/github", Ops: []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/release/*"}}
	if err := f.ks.CheckGrant("git/github", KindGit, "stickland1101/bridge.git", outGrant); err == nil ||
		!strings.Contains(err.Error(), string(CodeScopeExceeded)) {
		t.Fatalf("release grant against default entry policy must be scope-exceeded, got %v", err)
	}

	// An explicitly scoped entry (the pre-existing production shape) is not
	// widened by the code default: investigate/* stays outside its ceiling.
	f.put(KeyInput{Name: "git/github-legacy", Kind: KindGit, Secret: "ghs_legacy_fake_0123456789abcdef",
		Policy: KeyPolicy{Ops: []string{OpFetch, OpPush},
			Refs: []string{"refs/heads/fix/*", "refs/heads/feat/*", "refs/heads/beta", "refs/heads/main", "refs/heads/crawl/*"}}})
	legacyGrant := Grant{Entry: "git/github-legacy", Ops: []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/investigate/*"}}
	if err := f.ks.CheckGrant("git/github-legacy", KindGit, "stickland1101/bridge.git", legacyGrant); err == nil ||
		!strings.Contains(err.Error(), string(CodeScopeExceeded)) {
		t.Fatalf("investigate grant against legacy entry policy must be scope-exceeded, got %v", err)
	}
}

// TestE2EInvestigatePushAllowedProtectedForceDeleteDenied proves the real
// relay plane: with DefaultGrants, an investigate/* push lands upstream,
// while a direct main push, a force push, a ref deletion, and a push outside
// ref_allow are all still refused (scope/protected denials map to 403).
func TestE2EInvestigatePushAllowedProtectedForceDeleteDenied(t *testing.T) {
	e := newE2E(t, DefaultGrants("git/test"))
	const invRef = "refs/heads/investigate/newapi-gap16-split-20261215"

	work := e.clone("work")
	e.mustRun(work, "checkout", "-q", "-b", "investigate/newapi-gap16-split-20261215")
	e.commit(work, "INVESTIGATE.md", "investigate\n", "investigate")
	if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:"+invRef)...); err != nil {
		t.Fatalf("push of investigate/* should be allowed: %v\n%s", err, out)
	}
	tip := e.bareRev(invRef)
	if tip == "" {
		t.Fatalf("upstream did not receive %s", invRef)
	}
	if got := strings.TrimSpace(mustStdout(t, work, e, "rev-parse", "HEAD")); got != tip {
		t.Fatalf("upstream tip %s != local HEAD %s", tip, got)
	}

	deny := func(name string, want DenialCode, run func() (string, error)) {
		t.Helper()
		out, err := run()
		if err == nil {
			t.Fatalf("%s must fail:\n%s", name, out)
		}
		if ev := e.lastDeny(); ev == nil || ev.Code != string(want) {
			t.Fatalf("%s: want %s deny, got %+v", name, want, ev)
		}
		if got := statusFor(want); got != http.StatusForbidden {
			t.Fatalf("%s: denial %s maps to HTTP %d, want 403", name, want, got)
		}
	}

	e.commit(work, "MORE.md", "more\n", "more")
	deny("direct push to main", CodeProtectedRef, func() (string, error) {
		return e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:refs/heads/main")...)
	})
	if got := e.bareRev("refs/heads/main"); got == tip {
		t.Fatal("main moved via relay")
	}

	deny("branch outside ref_allow", CodeScopeExceeded, func() (string, error) {
		return e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:refs/heads/release/x")...)
	})
	if got := e.bareRev("refs/heads/release/x"); got != "" {
		t.Fatalf("unauthorized branch was created upstream: %s", got)
	}

	// Force: diverge from the pushed tip, then try to rewrite it.
	e.mustRun(work, "reset", "-q", "--hard", "origin/main")
	e.commit(work, "FORCED.md", "forced\n", "forced")
	deny("force push", CodeNonFastForward, func() (string, error) {
		return e.run(work, append(authArgs(e.token), "push", "-q", "--force", "origin", "HEAD:"+invRef)...)
	})
	if got := e.bareRev(invRef); got != tip {
		t.Fatalf("force push moved the upstream ref: %s != %s", got, tip)
	}

	deny("ref deletion", CodeDeleteDenied, func() (string, error) {
		return e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "investigate/newapi-gap16-split-20261215")...)
	})
	if got := e.bareRev(invRef); got != tip {
		t.Fatal("ref deletion moved/removed the upstream ref")
	}

	assertNoSecrets(t, e.auditFn, e.token, os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN"))
}
