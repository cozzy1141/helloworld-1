package credbroker

import (
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
)

// Regression coverage for the source-branch update/delete grant sub-item
// (lane 5441 / 5434 / 5277): beta already carries the relay delete policy
// (Grant.Delete + keystore entry AllowDelete, protected refs never deleted,
// bundle delete always refused, lease/dispatch issuance never grants Delete).
// These tests pin the merged-source-branch authorization decision and the
// fail-closed gates so deployment can be verified without weakening policy.

func TestDeleteGrantKeystoreAndIssuanceGates(t *testing.T) {
	f := newKeyFixture(t)

	// Default entry policy has AllowDelete=false: a Delete grant is refused
	// at issuance time, even on a lane ref.
	f.put(KeyInput{Name: "git/github", Kind: KindGit, Secret: "ghs_delgate_fake_0123456789abcdef"})
	delGrant := Grant{Entry: "git/github", Ops: []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/fix/*"}, Delete: true}
	if err := f.ks.CheckGrant("git/github", KindGit, "stickland1101/bridge.git", delGrant); err == nil ||
		!strings.Contains(err.Error(), string(CodeDeleteDenied)) {
		t.Fatalf("Delete grant against entry without AllowDelete must be delete-denied, got %v", err)
	}

	// Explicit AllowDelete on the entry opens the keystore ceiling; the
	// ref_allow reach still applies.
	f.put(KeyInput{Name: "git/github-delete", Kind: KindGit, Secret: "ghs_delgate_allow_fake_0123456789",
		Policy: KeyPolicy{Ops: []string{OpFetch, OpPush},
			Repos:       []string{"stickland1101/bridge"},
			Refs:        []string{"refs/heads/fix/*"},
			AllowDelete: true}})
	delGrant.Entry = "git/github-delete"
	if err := f.ks.CheckGrant("git/github-delete", KindGit, "stickland1101/bridge.git", delGrant); err != nil {
		t.Fatalf("Delete grant against AllowDelete entry must pass: %v", err)
	}
	outside := delGrant
	outside.RefAllow = []string{"refs/heads/main"}
	if err := f.ks.CheckGrant("git/github-delete", KindGit, "stickland1101/bridge.git", outside); err == nil ||
		!strings.Contains(err.Error(), string(CodeScopeExceeded)) {
		t.Fatalf("Delete grant outside entry refs must be scope-exceeded, got %v", err)
	}

	// Lease and dispatch declarations never carry Delete: normal lane
	// capabilities are intentionally delete-less.
	lease := leaseTestSpec()
	lease.Grants[0].Delete = true
	if err := lease.Validate(nil); err == nil || !strings.Contains(err.Error(), "delete") {
		t.Fatalf("lease declaration with Delete must be rejected, got %v", err)
	}
	dispatch := dispatchSpec()
	dispatch.Grants[0].Delete = true
	if err := dispatch.Validate(); err == nil || !strings.Contains(err.Error(), "delete") {
		t.Fatalf("dispatch declaration with Delete must be rejected, got %v", err)
	}
	if err := dispatch.ValidateLeaseGrants(); err == nil || !strings.Contains(err.Error(), "delete") {
		t.Fatalf("lease-mode dispatch declaration with Delete must be rejected, got %v", err)
	}
}

func TestE2EMergedSourceBranchDeleteAuthorization(t *testing.T) {
	const srcRef = "refs/heads/fix/merged-source"

	// setup creates fix/merged-source through the relay, merges it into beta
	// directly in the bare repository (simulating the merge batch landing),
	// and proves the source tip is an ancestor of beta.
	setupMergedSource := func(t *testing.T, e *e2e) (work, srcTip string) {
		t.Helper()
		work = e.clone("work")
		e.mustRun(work, "checkout", "-q", "-b", "fix/merged-source")
		e.commit(work, "MERGED.md", "merged\n", "source for merge")
		if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:"+srcRef)...); err != nil {
			t.Fatalf("create source branch: %v\n%s", err, out)
		}
		srcTip = e.bareRev(srcRef)
		if srcTip == "" {
			t.Fatal("source branch missing after create")
		}
		e.mustRun(work, "checkout", "-q", "-b", "beta", "origin/main")
		e.mustRun(work, "merge", "-q", "--no-ff", "-m", "merge source into beta", "fix/merged-source")
		e.mustRun(work, "push", "-q", e.bare, "HEAD:refs/heads/beta")
		betaTip := e.bareRev("refs/heads/beta")
		if betaTip == "" {
			t.Fatal("beta missing after direct merge setup")
		}
		if out, err := e.run(e.bare, "merge-base", "--is-ancestor", srcTip, betaTip); err != nil {
			t.Fatalf("source tip %s is not merged into beta %s: %v\n%s", srcTip, betaTip, err, out)
		}
		return work, srcTip
	}

	t.Run("default lane capability is delete-denied after merge", func(t *testing.T) {
		e := newE2E(t, defaultE2EGrants())
		work, srcTip := setupMergedSource(t, e)
		out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "fix/merged-source")...)
		if err == nil {
			t.Fatalf("merged source delete without Delete grant must fail:\n%s", out)
		}
		if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeDeleteDenied) || ev.Scope != srcRef {
			t.Fatalf("want delete-denied on %s, got %+v", srcRef, ev)
		}
		if got := statusFor(CodeDeleteDenied); got != http.StatusForbidden {
			t.Fatalf("delete-denied maps to HTTP %d, want 403", got)
		}
		if got := e.bareRev(srcRef); got != srcTip {
			t.Fatalf("denied delete changed source ref: %s != %s", got, srcTip)
		}
		assertNoSecrets(t, e.auditFn, e.token, os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN"))
	})

	t.Run("Delete grant allows the merged source ref only", func(t *testing.T) {
		grants := defaultE2EGrants()
		grants[0].Delete = true
		e := newE2E(t, grants)
		work, _ := setupMergedSource(t, e)
		betaTip := e.bareRev("refs/heads/beta")

		// The merged, non-protected source branch inside ref_allow deletes.
		out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "fix/merged-source")...)
		if err != nil {
			t.Fatalf("merged source delete with Delete grant: %v\n%s", err, out)
		}
		if got := e.bareRev(srcRef); got != "" {
			t.Fatalf("source ref still present after granted delete: %s", got)
		}

		// Protected beta and out-of-scope refs remain refused even with the
		// same Delete grant.
		out, err = e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "refs/heads/beta")...)
		if err == nil {
			t.Fatalf("beta deletion must fail:\n%s", out)
		}
		if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeProtectedRef) {
			t.Fatalf("want protected-ref for beta delete, got %+v", ev)
		}
		if got := e.bareRev("refs/heads/beta"); got != betaTip {
			t.Fatalf("beta moved after refused delete: %s != %s", got, betaTip)
		}

		// Seed a branch outside ref_allow directly; deletion is refused by
		// the ordinary scope gate before Delete can apply.
		e.mustRun(work, "push", "-q", e.bare, "HEAD:refs/heads/release/keep")
		keepTip := e.bareRev("refs/heads/release/keep")
		out, err = e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "refs/heads/release/keep")...)
		if err == nil {
			t.Fatalf("out-of-scope deletion must fail:\n%s", out)
		}
		if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeScopeExceeded) {
			t.Fatalf("want scope-exceeded for out-of-scope delete, got %+v", ev)
		}
		if got := e.bareRev("refs/heads/release/keep"); got != keepTip {
			t.Fatalf("out-of-scope ref changed after denied delete: %s != %s", got, keepTip)
		}
		assertNoSecrets(t, e.auditFn, e.token, os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN"))
	})
}

func TestBundleDeleteAlwaysDeniedEvenWithGrant(t *testing.T) {
	grants := defaultBundleGrants()
	grants[0].RefAllow = []string{"refs/heads/fix/*", "refs/heads/feat/*"}
	grants[0].Delete = true
	f := newBundleE2E(t, 4096, grants)
	bundle := f.makeBundle(t, "fix/bundle-delete", "bundle")
	status, body, _ := f.push(f.token, "refs/heads/fix/bundle-delete", bundle,
		map[string]string{bundleHeaderDelete: "true"})
	if status != http.StatusForbidden {
		t.Fatalf("bundle delete with Delete grant: status %d body %s, want 403", status, body)
	}
	var d struct {
		Code string `json:"code"`
	}
	if err := json.Unmarshal(body, &d); err != nil {
		t.Fatalf("decode bundle deny body: %v (%s)", err, body)
	}
	if d.Code != string(CodeDeleteDenied) {
		t.Fatalf("bundle delete denial code = %q, want %s", d.Code, CodeDeleteDenied)
	}
}
