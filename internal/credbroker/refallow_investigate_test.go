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

// Regression for lane 5324 (push of
// investigate/bridge-keeper-integration-internal-20261216 refused with
// HTTP 403 scope-exceeded): 846a556 widened the two code defaults, but the
// 1910 tests only proved branch creation. These tests pin the dispatch
// matrix a live investigate lane needs: create AND fast-forward update of
// investigate/* on the bound repo are allowed, an out-of-scope ref is still
// refused on both create and update, and the same investigate/* push to any
// other repository is refused as repo-not-allowed (403) at both the
// Authorize gate and the real relay.

func TestInvestigateDefaultGrantsCrossRepoDenied(t *testing.T) {
	s := newTestStore(t)
	tok, _ := issue(t, s, IssueInput{Trace: "tr-inv-xrepo", Repo: "acme/demo", Grants: DefaultGrants("git/test")})
	const invRef = "refs/heads/investigate/bridge-keeper-integration-internal-20261216"

	// Control: the bound repo admits the investigate/* push.
	if _, d := s.Authorize(tok, "git/test", "acme/demo", OpPush, invRef); d != nil {
		t.Fatalf("same-repo investigate push must be allowed, got %+v", d)
	}
	// The repo dimension is independent of the ref dimension: even an
	// allowed lane prefix (investigate/* or fix/*) must not cross repos.
	for _, tc := range []struct{ repo, ref string }{
		{"acme/other", invRef},
		{"acme/other.git", invRef},
		{"stickland1101/bridge", invRef},
		{"stickland1101/bridge.git", invRef},
		{"other/demo", invRef},
		{"acme/other", "refs/heads/fix/x"},
	} {
		_, d := s.Authorize(tok, "git/test", tc.repo, OpPush, tc.ref)
		if d == nil || d.Code != CodeRepoNotAllowed {
			t.Fatalf("cross-repo push repo=%q ref=%q denial = %+v, want %s", tc.repo, tc.ref, d, CodeRepoNotAllowed)
		}
		if got := statusFor(d.Code); got != http.StatusForbidden {
			t.Fatalf("cross-repo push repo=%q denial status = %d, want 403", tc.repo, got)
		}
	}
}

// TestE2EInvestigateCreateUpdateOutOfScopeAndCrossRepo proves the relay
// plane for the exact branch lane 5324 failed to push: creation, then a
// normal fast-forward update, both land upstream under DefaultGrants; a
// release/* create and update are scope-exceeded; and pushing the same
// investigate/* ref through a different repository path on the same relay
// is repo-not-allowed.
func TestE2EInvestigateCreateUpdateOutOfScopeAndCrossRepo(t *testing.T) {
	e := newE2E(t, DefaultGrants("git/test"))
	const invBranch = "investigate/bridge-keeper-integration-internal-20261216"
	const invRef = "refs/heads/" + invBranch

	work := e.clone("work")
	e.mustRun(work, "checkout", "-q", "-b", invBranch)

	pushRelay := func(url, ref string) (string, error) {
		return e.run(work, append(authArgs(e.token), "push", "-q", url, "HEAD:"+ref)...)
	}
	head := func() string {
		return strings.TrimSpace(mustStdout(t, work, e, "rev-parse", "HEAD"))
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

	// Create: first push of investigate/* lands upstream.
	e.commit(work, "INVESTIGATE.md", "v1\n", "investigate v1")
	if out, err := pushRelay(e.url, invRef); err != nil {
		t.Fatalf("create push of investigate/* should be allowed: %v\n%s", err, out)
	}
	createTip := e.bareRev(invRef)
	if createTip == "" {
		t.Fatalf("upstream did not receive created %s", invRef)
	}
	if createTip != head() {
		t.Fatalf("created upstream tip %s != local HEAD %s", createTip, head())
	}

	// Update: a second, fast-forward (no --force) push moves the ref.
	e.commit(work, "INVESTIGATE2.md", "v2\n", "investigate v2")
	if out, err := pushRelay(e.url, invRef); err != nil {
		t.Fatalf("fast-forward update push of investigate/* should be allowed: %v\n%s", err, out)
	}
	updateTip := e.bareRev(invRef)
	if updateTip == createTip || updateTip != head() {
		t.Fatalf("updated upstream tip %s, want new HEAD %s (create tip %s)", updateTip, head(), createTip)
	}

	// Out of scope, create: release/* is not in the default ref_allow.
	deny("create branch outside ref_allow", CodeScopeExceeded, func() (string, error) {
		return pushRelay(e.url, "refs/heads/release/x")
	})
	if got := e.bareRev("refs/heads/release/x"); got != "" {
		t.Fatalf("unauthorized branch was created upstream: %s", got)
	}

	// Out of scope, update: seed release/preexisting directly in the bare
	// repo (bypassing the relay, as an operator/legacy branch would exist),
	// then a relay update of it must still be scope-exceeded and unmoved.
	e.mustRun(work, "push", "-q", e.bare, "HEAD:refs/heads/release/preexisting")
	seeded := e.bareRev("refs/heads/release/preexisting")
	if seeded == "" {
		t.Fatal("fixture failed to seed refs/heads/release/preexisting")
	}
	e.commit(work, "INVESTIGATE3.md", "v3\n", "investigate v3")
	deny("update branch outside ref_allow", CodeScopeExceeded, func() (string, error) {
		return pushRelay(e.url, "refs/heads/release/preexisting")
	})
	if got := e.bareRev("refs/heads/release/preexisting"); got != seeded {
		t.Fatalf("out-of-scope update moved upstream ref: %s != seeded %s", got, seeded)
	}

	// Cross-repo: the fixture token is bound to owner/demo.git, so the same
	// investigate/* push via another repository path on the same relay must
	// be repo-not-allowed (403) and must not move the bound repo's ref.
	otherURL := e.relay.URL + "/v1/git/git%2Ftest/owner/other.git"
	deny("cross-repo investigate push", CodeRepoNotAllowed, func() (string, error) {
		return pushRelay(otherURL, invRef)
	})
	if got := e.bareRev(invRef); got != updateTip {
		t.Fatalf("cross-repo push moved upstream ref: %s != %s", got, updateTip)
	}

	assertNoSecrets(t, e.auditFn, e.token, os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN"))
}
