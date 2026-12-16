package credbroker

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"
)

// This file pins the *layer* at which an investigate/* lease is refused on a
// live-shaped broker, rather than re-testing the code defaults (already
// covered by refallow_investigate_test.go).
//
// The production entry (executor-cred shape) names its refs explicitly:
// fix/*, feat/*, beta, main, crawl/* — no investigate/*. CheckGrant compares
// every declared grant pattern against that explicit entry ceiling at mint
// time (leasebootstrap.go checkKeyGrants -> keystore.go CheckGrant), so:
//
//  1. a declaration naming investigate/* is refused during Bootstrap with
//     scope-exceeded (403) even though its *shape* passes LeaseSpec.Validate;
//  2. widening the entry row to include investigate/* is sufficient: the same
//     declaration mints, investigate/* pushes, main stays protected and a
//     foreign repo stays repo-not-allowed;
//  3. the widening never smuggles main into a merge grant and never lets a
//     merge grant ride a wildcard repo binding.
//
// No policy code changes accompany these tests: 846a556 already widened both
// code defaults, and an explicitly scoped entry stays exactly as wide as the
// operator wrote it.

// liveEntryRefs is the entry ceiling observed for the production executor-cred
// entry: lane prefixes plus the integration refs it may merge into, and no
// investigate/*.
func liveEntryRefs() []string {
	return []string{
		"refs/heads/fix/*", "refs/heads/feat/*", "refs/heads/beta",
		"refs/heads/main", "refs/heads/crawl/*",
	}
}

// newMintFixture builds a lease issuer whose git entry is keystore-backed with
// the given explicit ref ceiling, so the mint path is the real one
// (Bootstrap -> checkKeyGrants -> CheckGrant), not a direct CheckGrant call.
func newMintFixture(t *testing.T, refs []string) (*LeaseIssuer, *leaseFixture) {
	t.Helper()
	f := newLeaseFixture(t, false)
	kf := newKeyFixture(t)
	kf.put(KeyInput{
		Name: "git/github", Kind: KindGit, Secret: "ghs_investigate_mint_0123456789abcdef",
		Policy: KeyPolicy{Ops: []string{OpFetch, OpPush}, Refs: refs},
	})
	entries := map[string]Entry{"git/github": {
		Name: "git/github", Kind: KindGit, Upstream: "http://127.0.0.1:1",
		Username: "x-access-token", KeyRef: "git/github",
	}}
	issuer := NewLeaseIssuer(f.store, f.audit, entries)
	issuer.Keys = kf.ks
	return issuer, f
}

// mintSpec is a lease declaration in the shape a live lane sends: an exact repo
// binding and one merge-bound git grant whose ref_allow spells out the lane
// prefixes plus the beta merge target (allow_integration).
func mintSpec(lease string, refAllow ...string) LeaseSpec {
	spec := leaseTestSpec()
	spec.Lease = lease
	spec.Lane = "lane-" + lease
	spec.Repo = "stickland1101/bridge.git"
	spec.Grants = []Grant{{
		Entry: "git/github", Ops: []string{OpFetch, OpPush},
		RefAllow:         refAllow,
		RefDeny:          []string{"refs/heads/main", "refs/heads/master"},
		AllowIntegration: true,
	}}
	return spec
}

func lastDenyRow(t *testing.T, auditFn string) Event {
	t.Helper()
	raw, err := os.ReadFile(auditFn)
	if err != nil {
		t.Fatalf("read audit: %v", err)
	}
	var rows []Event
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var ev Event
		if err := json.Unmarshal([]byte(line), &ev); err != nil {
			t.Fatalf("parse audit row %q: %v", line, err)
		}
		rows = append(rows, ev)
	}
	for i := len(rows) - 1; i >= 0; i-- {
		if rows[i].Event == "deny" {
			return rows[i]
		}
	}
	t.Fatal("audit log has no deny row")
	return Event{}
}

// TestInvestigateLeaseMintRefusedByExplicitEntryCeiling proves the live
// refusal happens at mint/issuance, not at declaration parsing and not for a
// generic lane ref: the investigate/* declaration is a valid lease shape, but
// the explicit entry ceiling refuses it with scope-exceeded (403) and mints
// nothing. A fix/* declaration against the same entry mints, yet its token
// still cannot push investigate/* — that is the push-time layer.
func TestInvestigateLeaseMintRefusedByExplicitEntryCeiling(t *testing.T) {
	issuer, f := newMintFixture(t, liveEntryRefs())

	investigate := mintSpec("lease-inv",
		"refs/heads/fix/*", "refs/heads/feat/*", "refs/heads/investigate/*", "refs/heads/beta")

	// Layer 1: the declaration shape is accepted for investigate/*.
	if err := investigate.Validate(issuer.Entries); err != nil {
		t.Fatalf("investigate/* declaration shape must validate: %v", err)
	}

	// Layer 2: the explicit entry ceiling refuses it at mint.
	token, cap, err := issuer.Bootstrap(investigate)
	if err == nil {
		t.Fatalf("mint must fail against the explicit entry ceiling, got token for %+v", cap)
	}
	var d *Denial
	if !errors.As(err, &d) {
		t.Fatalf("mint error is not a Denial: %v", err)
	}
	if d.Code != CodeScopeExceeded || d.Scope != "refs/heads/investigate/*" {
		t.Fatalf("mint denial = %+v, want %s for refs/heads/investigate/*", d, CodeScopeExceeded)
	}
	if got := statusFor(d.Code); got != http.StatusForbidden {
		t.Fatalf("mint denial status = %d, want 403", got)
	}
	if token != "" {
		t.Fatal("a token was returned despite the denial")
	}
	if got := f.store.List(); len(got) != 0 {
		t.Fatalf("denied mint left %d capabilities in the store, want 0", len(got))
	}
	if ev := lastDenyRow(t, f.auditFn); ev.Code != string(CodeScopeExceeded) ||
		!strings.Contains(ev.Detail, "keystore policy") {
		t.Fatalf("audit deny row = %+v, want code %s with a keystore-policy detail", ev, CodeScopeExceeded)
	}

	// Control: a fix/* declaration inside the same ceiling mints, and the
	// investigate refusal then shows up at the push gate (grant ref_allow).
	control := mintSpec("lease-fix", "refs/heads/fix/*", "refs/heads/beta")
	tok, _, err := issuer.Bootstrap(control)
	if err != nil {
		t.Fatalf("fix/* declaration inside the entry ceiling must mint: %v", err)
	}
	if _, d := f.store.Authorize(tok, "git/github", "stickland1101/bridge", OpPush,
		"refs/heads/investigate/probe-20261216"); d == nil || d.Code != CodeScopeExceeded {
		t.Fatalf("push outside the minted grant ref_allow denial = %+v, want %s", d, CodeScopeExceeded)
	}
}

// TestInvestigateLeaseMintAllowedWithWidenedEntry proves the minimal repair is
// the entry row, not code: once the entry ceiling names investigate/*, the
// same declaration mints and the resulting token admits investigate/* while
// direct main stays protected (even under the merge grant) and a foreign repo
// stays repo-not-allowed.
func TestInvestigateLeaseMintAllowedWithWidenedEntry(t *testing.T) {
	refs := append(liveEntryRefs(), "refs/heads/investigate/*")
	issuer, f := newMintFixture(t, refs)

	spec := mintSpec("lease-inv-ok",
		"refs/heads/fix/*", "refs/heads/feat/*", "refs/heads/investigate/*", "refs/heads/beta")
	token, _, err := issuer.Bootstrap(spec)
	if err != nil {
		t.Fatalf("mint with investigate/* in the entry ceiling must succeed: %v", err)
	}

	cases := []struct {
		name string
		repo string
		ref  string
		code DenialCode // "" means allow
	}{
		{"investigate allowed", "stickland1101/bridge", "refs/heads/investigate/broker-investigate-ref-allow-20261216", ""},
		{"investigate nested allowed", "stickland1101/bridge", "refs/heads/investigate/team/topic", ""},
		{"fix still allowed", "stickland1101/bridge", "refs/heads/fix/x", ""},
		{"merge target beta allowed", "stickland1101/bridge", "refs/heads/beta", ""},
		{"direct main denied", "stickland1101/bridge", "refs/heads/main", CodeProtectedRef},
		{"main never merge-bound", "stickland1101/bridge", "refs/heads/master", CodeProtectedRef},
		{"foreign repo denied", "other/demo", "refs/heads/investigate/broker-investigate-ref-allow-20261216", CodeRepoNotAllowed},
		{"bare investigate prefix denied", "stickland1101/bridge", "refs/heads/investigate", CodeScopeExceeded},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, d := f.store.Authorize(token, "git/github", tc.repo, OpPush, tc.ref)
			if tc.code == "" {
				if d != nil {
					t.Fatalf("push %s must be allowed, got %+v", tc.ref, d)
				}
				return
			}
			if d == nil || d.Code != tc.code {
				t.Fatalf("push %s denial = %+v, want %s", tc.ref, d, tc.code)
			}
			if got := statusFor(d.Code); got != http.StatusForbidden {
				t.Fatalf("push %s denial status = %d, want 403", tc.ref, got)
			}
		})
	}
}

// TestInvestigateMergeGrantMainAndWildcardRepoStillRefused pins the two
// boundaries the investigate/* widening must not move: main can never be a
// merge target (or ride a legacy allow_integration), and a merge grant still
// requires an exact repo binding, so a wildcard repo stays refused.
func TestInvestigateMergeGrantMainAndWildcardRepoStillRefused(t *testing.T) {
	refs := append(liveEntryRefs(), "refs/heads/investigate/*")
	issuer, _ := newMintFixture(t, refs)

	mainMerge := mintSpec("lease-main", "refs/heads/investigate/*", "refs/heads/main")
	if err := mainMerge.Validate(issuer.Entries); err == nil ||
		!strings.Contains(err.Error(), "disallowed integration ref") {
		t.Fatalf("allow_integration naming main must be refused, got %v", err)
	}

	explicitMain := mintSpec("lease-main-ref", "refs/heads/investigate/*")
	explicitMain.Grants[0].AllowIntegration = false
	explicitMain.Grants[0].MergeRef = "refs/heads/main"
	if err := explicitMain.Validate(issuer.Entries); err == nil ||
		!strings.Contains(err.Error(), "disallowed integration ref") {
		t.Fatalf("merge_ref main must be refused, got %v", err)
	}

	wildcard := mintSpec("lease-wild", "refs/heads/investigate/*", "refs/heads/beta")
	wildcard.Repo = "stickland1101/*.git"
	if err := wildcard.Validate(issuer.Entries); err == nil ||
		!strings.Contains(err.Error(), "exact repo binding") {
		t.Fatalf("merge grant on a wildcard repo must be refused, got %v", err)
	}

	// And the same wildcard declaration cannot mint either.
	if _, _, err := issuer.Bootstrap(wildcard); err == nil {
		t.Fatal("wildcard-repo merge lease must not mint")
	}
}
