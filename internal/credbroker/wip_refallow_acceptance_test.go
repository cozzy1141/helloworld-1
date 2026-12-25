package credbroker

import (
	"testing"
	"time"
)

// WIP checkpoint ref_allow acceptance (independent acceptance route).
//
// Background: session checkpoint early-push targets refs/heads/wip/<session>
// (cmd/acp-remote/session_checkpoint.go checkpointRefFor: BRIDGE_LANE_ID >
// trace > sid, sanitizeCheckpointRefPart), but the broker ref_allow ceiling
// only admits fix/*, feat/* (+ beta/crawl merge forms), so every checkpoint
// push is scope-exceeded.
//
// Interface assumptions pinned here (coordinator: align implementation to
// these, or amend this file with justification -- never weaken the
// cross-session denial):
//
//  1. No new grant field is required. The capability already carries the
//     session identity (Capability.Lane / Capability.Session, set from
//     IssueInput at mint). The broker derives the one writable checkpoint
//     ref as refs/heads/wip/<sanitized identity>, where sanitization matches
//     sanitizeCheckpointRefPart in session_checkpoint.go exactly
//     ([A-Za-z0-9._-] kept, everything else '-', trimmed of ".-/", max 80).
//     The identity used MUST equal the id checkpointRefFor puts in the ref
//     (BRIDGE_LANE_ID when present); Trace is a different coordinate and is
//     deliberately set to a different value below.
//  2. A capability minted with the ordinary default grants (fix/*, feat/*)
//     can push its own wip ref without re-minting / without an explicit
//     wip pattern in RefAllow (existing live sessions keep working).
//  3. Defense in depth at Authorize time, not only at mint time: a persisted
//     broad pattern (refs/heads/wip/*) or a persisted exact pattern naming
//     ANOTHER session's wip ref must never authorize a cross-session write,
//     and issuance must refuse to mint a broad wip/* grant.
//  4. The writable wip ref is exact and single-segment: no nested
//     wip/<own>/extra, no case variants, no prefix forgeries, no traversal.
//  5. A capability with no session identity gets NO wip ref at all -- in
//     particular not the shared refs/heads/wip/unknown fallback.
//  6. main/master/beta stay protected, fix/* and feat/* do not regress,
//     ref_deny still wins, repo binding still applies, wip deletion is
//     denied at the relay command gate.

const (
	wipAcceptOwn   = "sess-own-1"
	wipAcceptOther = "sess-other-2"
	wipAcceptRepo  = "acme/demo"
)

// wipAcceptCap builds a capability record directly (persisted-record shape),
// so Authorize is judged even for grant shapes issuance would refuse today.
func wipAcceptCap(refAllow []string) *Capability {
	now := time.Now()
	return &Capability{
		Trace:        "tr-different-coordinate",
		Session:      wipAcceptOwn,
		Lane:         wipAcceptOwn,
		Repo:         wipAcceptRepo,
		Status:       StatusActive,
		IssuedAt:     now.Add(-time.Minute),
		ExpiresAt:    now.Add(time.Hour),
		MaxExpiresAt: now.Add(2 * time.Hour),
		Grants: []Grant{{
			Entry:    "git/test",
			Ops:      []string{OpFetch, OpPush},
			RefAllow: refAllow,
			RefDeny:  []string{"refs/heads/main", "refs/heads/master", "refs/heads/beta"},
		}},
	}
}

func wipAcceptAuthorize(t *testing.T, c *Capability, repo, ref string) *Denial {
	t.Helper()
	return c.Authorize(time.Now(), "git/test", repo, OpPush, ref)
}

// Core matrix on an ordinary default-grants capability: own wip allowed,
// everything else in the wip namespace and protected refs denied,
// fix/feat unchanged (PASS_TO_PASS).
func TestWipRefAllowAcceptanceMatrix(t *testing.T) {
	c := wipAcceptCap(DefaultLaneRefAllow())
	cases := []struct {
		name string
		repo string
		ref  string
		deny bool // any denial code acceptable unless code set
		code DenialCode
	}{
		{"own wip allowed", wipAcceptRepo, "refs/heads/wip/" + wipAcceptOwn, false, ""},
		{"other session wip denied", wipAcceptRepo, "refs/heads/wip/" + wipAcceptOther, true, ""},
		{"main denied", wipAcceptRepo, "refs/heads/main", true, CodeProtectedRef},
		{"master denied", wipAcceptRepo, "refs/heads/master", true, CodeProtectedRef},
		{"beta denied", wipAcceptRepo, "refs/heads/beta", true, CodeProtectedRef},
		{"fix PASS_TO_PASS", wipAcceptRepo, "refs/heads/fix/topic", false, ""},
		{"feat PASS_TO_PASS", wipAcceptRepo, "refs/heads/feat/topic", false, ""},
		{"own wip cross-repo denied", "acme/other", "refs/heads/wip/" + wipAcceptOwn, true, CodeRepoNotAllowed},
		// Prefix forgeries / traversal / shape attacks.
		{"wipx prefix forgery", wipAcceptRepo, "refs/heads/wipx/" + wipAcceptOwn, true, ""},
		{"wip-dash prefix forgery", wipAcceptRepo, "refs/heads/wip-" + wipAcceptOwn, true, ""},
		{"bare wip", wipAcceptRepo, "refs/heads/wip", true, ""},
		{"empty wip segment", wipAcceptRepo, "refs/heads/wip/", true, ""},
		{"traversal to main", wipAcceptRepo, "refs/heads/wip/../main", true, ""},
		{"own traversal to main", wipAcceptRepo, "refs/heads/wip/" + wipAcceptOwn + "/../main", true, ""},
		{"dot segment", wipAcceptRepo, "refs/heads/wip/./" + wipAcceptOwn, true, ""},
		{"double slash", wipAcceptRepo, "refs/heads/wip//" + wipAcceptOwn, true, ""},
		{"nested under own", wipAcceptRepo, "refs/heads/wip/" + wipAcceptOwn + "/extra", true, ""},
		{"case variant namespace", wipAcceptRepo, "refs/heads/WIP/" + wipAcceptOwn, true, ""},
		{"case variant identity", wipAcceptRepo, "refs/heads/wip/SESS-OWN-1", true, ""},
		{"tag namespace", wipAcceptRepo, "refs/tags/wip/" + wipAcceptOwn, true, ""},
		{"lock suffix", wipAcceptRepo, "refs/heads/wip/" + wipAcceptOwn + ".lock", true, ""},
		{"unknown shared fallback denied for identified cap", wipAcceptRepo, "refs/heads/wip/unknown", true, ""},
		{"outside namespace still denied", wipAcceptRepo, "refs/heads/release/x", true, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := wipAcceptAuthorize(t, c, tc.repo, tc.ref)
			if !tc.deny {
				if d != nil {
					t.Fatalf("push %s must be allowed, got denial %+v", tc.ref, d)
				}
				return
			}
			if d == nil {
				t.Fatalf("push %s must be denied, got allowed", tc.ref)
			}
			if tc.code != "" && d.Code != tc.code {
				t.Fatalf("push %s denial code = %s, want %s (%+v)", tc.ref, d.Code, tc.code, d)
			}
		})
	}
}

// Persisted broad/exact-other wip patterns must not widen authority:
// cross-session write stays denied even if such a grant was minted or
// hand-edited into the store. Own exact pattern remains usable.
func TestWipRefAllowPersistedPatternCannotCrossWrite(t *testing.T) {
	broad := wipAcceptCap([]string{"refs/heads/fix/*", "refs/heads/feat/*", "refs/heads/wip/*"})
	if d := wipAcceptAuthorize(t, broad, wipAcceptRepo, "refs/heads/wip/"+wipAcceptOther); d == nil {
		t.Fatal("persisted refs/heads/wip/* must not authorize another session's wip ref")
	}
	if d := wipAcceptAuthorize(t, broad, wipAcceptRepo, "refs/heads/wip/"+wipAcceptOwn); d != nil {
		t.Fatalf("own wip must stay allowed under broad persisted pattern, got %+v", d)
	}
	if d := wipAcceptAuthorize(t, broad, wipAcceptRepo, "refs/heads/main"); d == nil {
		t.Fatal("broad wip pattern must not authorize main")
	}

	exactOther := wipAcceptCap([]string{"refs/heads/fix/*", "refs/heads/wip/" + wipAcceptOther})
	if d := wipAcceptAuthorize(t, exactOther, wipAcceptRepo, "refs/heads/wip/"+wipAcceptOther); d == nil {
		t.Fatal("persisted exact pattern naming another session's wip ref must not authorize cross-write")
	}

	exactOwn := wipAcceptCap([]string{"refs/heads/fix/*", "refs/heads/wip/" + wipAcceptOwn})
	if d := wipAcceptAuthorize(t, exactOwn, wipAcceptRepo, "refs/heads/wip/"+wipAcceptOwn); d != nil {
		t.Fatalf("own exact wip pattern must be allowed, got %+v", d)
	}
	if d := wipAcceptAuthorize(t, exactOwn, wipAcceptRepo, "refs/heads/wip/"+wipAcceptOther); d == nil {
		t.Fatal("own exact wip pattern must not authorize another session")
	}
}

// Issuance must refuse a broad wip wildcard grant (mint-time half of the
// cross-write defence), while an ordinary default-grants capability issued
// through the store can push its own wip ref end to end at the gate.
func TestWipRefAllowIssuanceAndStoreGate(t *testing.T) {
	s := newTestStore(t)
	_, _, err := s.Issue(IssueInput{
		Trace: "tr-x", Session: wipAcceptOwn, Lane: wipAcceptOwn, Repo: wipAcceptRepo,
		Grants: []Grant{{Entry: "git/test", Ops: []string{OpFetch, OpPush},
			RefAllow: []string{"refs/heads/fix/*", "refs/heads/wip/*"}}},
	})
	if err == nil {
		t.Fatal("issuing a refs/heads/wip/* wildcard grant must be refused")
	}

	tok, _ := issue(t, s, IssueInput{
		Trace: "tr-different-coordinate", Session: wipAcceptOwn, Lane: wipAcceptOwn,
		Repo: wipAcceptRepo, Grants: DefaultGrants("git/test"),
	})
	if _, d := s.Authorize(tok, "git/test", wipAcceptRepo, OpPush, "refs/heads/wip/"+wipAcceptOwn); d != nil {
		t.Fatalf("store-issued default capability must push own wip, got %+v", d)
	}
	if _, d := s.Authorize(tok, "git/test", wipAcceptRepo, OpPush, "refs/heads/wip/"+wipAcceptOther); d == nil {
		t.Fatal("store-issued capability must not push another session's wip")
	}
	if _, d := s.Authorize(tok, "git/test", wipAcceptRepo, OpPush, "refs/heads/fix/topic"); d != nil {
		t.Fatalf("fix/* PASS_TO_PASS broken, got %+v", d)
	}
}

// No identity => no wip authority, including the shared wip/unknown ref.
func TestWipRefAllowNoIdentityNoWip(t *testing.T) {
	c := wipAcceptCap(DefaultLaneRefAllow())
	c.Session, c.Lane, c.Trace = "", "", ""
	for _, ref := range []string{
		"refs/heads/wip/unknown",
		"refs/heads/wip/" + wipAcceptOwn,
		"refs/heads/wip/anything",
	} {
		if d := wipAcceptAuthorize(t, c, wipAcceptRepo, ref); d == nil {
			t.Fatalf("identity-less capability must not push %s", ref)
		}
	}
	if d := wipAcceptAuthorize(t, c, wipAcceptRepo, "refs/heads/fix/topic"); d != nil {
		t.Fatalf("identity-less capability keeps fix/*, got %+v", d)
	}
}

// Identity sanitization must match checkpointRefFor: an identity with
// characters outside [A-Za-z0-9._-] maps to the sanitized ref segment,
// and only that segment.
func TestWipRefAllowIdentitySanitizationMatchesCheckpoint(t *testing.T) {
	c := wipAcceptCap(DefaultLaneRefAllow())
	c.Session, c.Lane = "sess own:1", "sess own:1" // checkpoint ref: wip/sess-own-1
	if d := wipAcceptAuthorize(t, c, wipAcceptRepo, "refs/heads/wip/sess-own-1"); d != nil {
		t.Fatalf("sanitized own wip ref must be allowed, got %+v", d)
	}
	if d := wipAcceptAuthorize(t, c, wipAcceptRepo, "refs/heads/wip/sess own:1"); d == nil {
		t.Fatal("unsanitized wip ref must be denied")
	}
}

// ref_deny still wins over the wip allowance.
func TestWipRefAllowRefDenyWins(t *testing.T) {
	c := wipAcceptCap(DefaultLaneRefAllow())
	c.Grants[0].RefDeny = append(c.Grants[0].RefDeny, "refs/heads/wip/"+wipAcceptOwn)
	if d := wipAcceptAuthorize(t, c, wipAcceptRepo, "refs/heads/wip/"+wipAcceptOwn); d == nil {
		t.Fatal("ref_deny naming own wip ref must deny")
	}
}

// Relay command gate: create + fast-forward update of own wip admitted,
// deletion of own wip and any write to another session's wip denied.
// (Force/non-FF remains the ancestry layer's decision, as for fix/*.)
func TestWipRefAllowRelayCommandGate(t *testing.T) {
	store, err := OpenStore("")
	if err != nil {
		t.Fatal(err)
	}
	_, cap, err := store.Issue(IssueInput{
		Trace: "tr-different-coordinate", Session: wipAcceptOwn, Lane: wipAcceptOwn,
		Repo: wipAcceptRepo, TTL: 30 * time.Minute, Grants: DefaultGrants("git/test"),
	})
	if err != nil {
		t.Fatal(err)
	}
	relay := NewGitRelay(store, nil, nil)
	rt := &gitRoute{entryName: "git/test", repo: wipAcceptRepo}
	cases := []struct {
		name string
		cmd  pushCommand
		deny bool
	}{
		{"create own wip", pushCommand{Old: oidCreateOld, New: oidTipA, Ref: "refs/heads/wip/" + wipAcceptOwn}, false},
		{"ff update own wip", pushCommand{Old: oidTipA, New: oidTipB, Ref: "refs/heads/wip/" + wipAcceptOwn}, false},
		{"delete own wip denied", pushCommand{Old: oidTipA, New: oidCreateOld, Ref: "refs/heads/wip/" + wipAcceptOwn}, true},
		{"create other wip denied", pushCommand{Old: oidCreateOld, New: oidTipA, Ref: "refs/heads/wip/" + wipAcceptOther}, true},
		{"update other wip denied", pushCommand{Old: oidTipA, New: oidTipB, Ref: "refs/heads/wip/" + wipAcceptOther}, true},
		{"delete other wip denied", pushCommand{Old: oidTipA, New: oidCreateOld, Ref: "refs/heads/wip/" + wipAcceptOther}, true},
		{"main denied", pushCommand{Old: oidCreateOld, New: oidTipA, Ref: "refs/heads/main"}, true},
		{"beta denied", pushCommand{Old: oidCreateOld, New: oidTipA, Ref: "refs/heads/beta"}, true},
		{"fix PASS_TO_PASS", pushCommand{Old: oidCreateOld, New: oidTipA, Ref: "refs/heads/fix/topic"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := relay.checkPushCommand(cap, rt, tc.cmd)
			if tc.deny && d == nil {
				t.Fatalf("%s must be denied at command gate", tc.name)
			}
			if !tc.deny && d != nil {
				t.Fatalf("%s must be allowed at command gate, got %+v", tc.name, d)
			}
		})
	}
}
