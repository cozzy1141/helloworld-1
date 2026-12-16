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
	// setupSource creates branch through the relay and optionally merges it
	// into beta directly in the bare repository (simulating the merge batch
	// landing). When merge is true it also proves the source tip is an
	// ancestor of the live beta tip.
	setupSource := func(t *testing.T, e *e2e, branch string, merge bool) (work, srcRef, srcTip string) {
		t.Helper()
		srcRef = "refs/heads/" + branch
		work = e.clone("work-" + strings.ReplaceAll(branch, "/", "-"))
		e.mustRun(work, "checkout", "-q", "-b", branch)
		file := strings.ReplaceAll(branch, "/", "-") + ".md"
		e.commit(work, file, branch+"\n", "source "+branch)
		if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:"+srcRef)...); err != nil {
			t.Fatalf("create source branch %s: %v\n%s", branch, err, out)
		}
		srcTip = e.bareRev(srcRef)
		if srcTip == "" {
			t.Fatalf("source branch %s missing after create", branch)
		}
		if merge {
			if e.bareRev("refs/heads/beta") == "" {
				e.mustRun(work, "checkout", "-q", "-b", "beta", "origin/main")
			} else {
				e.mustRun(work, "fetch", "-q", e.bare, "refs/heads/beta:refs/heads/beta")
				e.mustRun(work, "checkout", "-q", "beta")
			}
			e.mustRun(work, "merge", "-q", "--no-ff", "-m", "merge "+branch+" into beta", branch)
			e.mustRun(work, "push", "-q", e.bare, "HEAD:refs/heads/beta")
			betaTip := e.bareRev("refs/heads/beta")
			if betaTip == "" {
				t.Fatal("beta missing after direct merge setup")
			}
			if out, err := e.run(e.bare, "merge-base", "--is-ancestor", srcTip, betaTip); err != nil {
				t.Fatalf("source tip %s is not merged into beta %s: %v\n%s", srcTip, betaTip, err, out)
			}
		}
		return work, srcRef, srcTip
	}

	t.Run("default capability deletes merged fix source without Delete grant", func(t *testing.T) {
		e := newE2E(t, defaultE2EGrants())
		work, srcRef, _ := setupSource(t, e, "fix/merged-source", true)
		if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "fix/merged-source")...); err != nil {
			t.Fatalf("merged source delete with normal capability: %v\n%s", err, out)
		}
		if got := e.bareRev(srcRef); got != "" {
			t.Fatalf("source ref still present after merged delete: %s", got)
		}
		allowed := false
		for _, ev := range e.events() {
			if ev.Event == "use.git" && ev.Decision == "allow" && ev.Op == OpPush && ev.Scope == srcRef {
				allowed = true
			}
		}
		if !allowed {
			t.Fatalf("merged source delete has no allow audit row for %s", srcRef)
		}
		assertNoSecrets(t, e.auditFn, e.token, os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN"))
	})

	t.Run("unmerged source branch is delete-denied even with Delete grant", func(t *testing.T) {
		grants := defaultE2EGrants()
		grants[0].Delete = true
		e := newE2E(t, grants)
		work, srcRef, srcTip := setupSource(t, e, "fix/unmerged-source", false)
		if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "fix/unmerged-source")...); err == nil {
			t.Fatalf("unmerged source delete must fail:\n%s", out)
		}
		if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeDeleteDenied) || ev.Scope != srcRef {
			t.Fatalf("want delete-denied on %s, got %+v", srcRef, ev)
		}
		if got := e.bareRev(srcRef); got != srcTip {
			t.Fatalf("denied unmerged delete changed source ref: %s != %s", got, srcTip)
		}
		assertNoSecrets(t, e.auditFn, e.token, os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN"))
	})

	t.Run("merged feat and investigate sources delete with plain capability", func(t *testing.T) {
		e := newE2E(t, DefaultGrants("git/test"))
		for _, branch := range []string{"feat/merged-feat", "investigate/merged-investigate"} {
			work, srcRef, _ := setupSource(t, e, branch, true)
			if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", srcRef)...); err != nil {
				t.Fatalf("merged %s delete with normal capability: %v\n%s", branch, err, out)
			}
			if got := e.bareRev(srcRef); got != "" {
				t.Fatalf("source ref %s still present after merged delete: %s", srcRef, got)
			}
		}
		assertNoSecrets(t, e.auditFn, e.token, os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN"))
	})

	t.Run("main and beta stay protected with grant combinations", func(t *testing.T) {
		e := newE2E(t, defaultE2EGrants())
		work := e.clone("work")
		mainTip := e.bareRev("refs/heads/main")
		if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "refs/heads/main")...); err == nil {
			t.Fatalf("delete main must fail:\n%s", out)
		}
		if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeProtectedRef) || ev.Scope != "refs/heads/main" {
			t.Fatalf("want protected-ref for delete main, got %+v", ev)
		}
		if got := e.bareRev("refs/heads/main"); got != mainTip {
			t.Fatalf("main moved after refused delete: %s != %s", got, mainTip)
		}

		// Beta with an explicit merge binding plus Delete grant still cannot
		// be deleted: checkPushCommand's protected-delete gate refuses it.
		grants := defaultE2EGrants()
		grants[0].Delete = true
		grants[0].MergeRef = MergeRefBeta
		eb := newE2E(t, grants)
		wb, _, _ := setupSource(t, eb, "fix/seed-beta", true)
		betaTip := eb.bareRev("refs/heads/beta")
		if out, err := eb.run(wb, append(authArgs(eb.token), "push", "-q", "origin", "--delete", "refs/heads/beta")...); err == nil {
			t.Fatalf("delete beta must fail:\n%s", out)
		}
		if ev := eb.lastDeny(); ev == nil || ev.Code != string(CodeDeleteDenied) || ev.Scope != "refs/heads/beta" {
			t.Fatalf("want delete-denied for delete beta, got %+v", ev)
		}
		if got := eb.bareRev("refs/heads/beta"); got != betaTip {
			t.Fatalf("beta moved after refused delete: %s != %s", got, betaTip)
		}
		assertNoSecrets(t, eb.auditFn, eb.token, os.Getenv("CREDBROKER_TEST_UPSTREAM_TOKEN"))
	})

	t.Run("backup and live refs are never deletable even with wildcard Delete grant", func(t *testing.T) {
		grants := defaultE2EGrants()
		grants[0].RefAllow = []string{"refs/heads/*"}
		grants[0].Delete = true
		e := newE2E(t, grants)
		work := e.clone("work")
		// Git cannot store both "backup" and "backup/keep" in one repo; the
		// exact-name patterns are covered by the unit matrix above, while
		// this E2E list exercises slash and dash patterns together.
		refs := []string{
			"refs/heads/backup/keep", "refs/heads/backup-2026",
			"refs/heads/live/keep", "refs/heads/live-2026",
			"refs/heads/release/keep",
		}
		args := []string{"push", "-q", e.bare}
		for _, ref := range refs {
			args = append(args, "HEAD:"+ref)
		}
		e.mustRun(work, args...)
		for _, ref := range refs {
			tip := e.bareRev(ref)
			if tip == "" {
				t.Fatalf("seed ref %s missing", ref)
			}
			if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", ref)...); err == nil {
				t.Fatalf("delete protected/non-source %s must fail:\n%s", ref, out)
			}
			if ev := e.lastDeny(); ev == nil || ev.Code != string(CodeDeleteDenied) || ev.Scope != ref {
				t.Fatalf("want delete-denied for %s, got %+v", ref, ev)
			}
			if got := e.bareRev(ref); got != tip {
				t.Fatalf("denied delete changed %s: %s != %s", ref, got, tip)
			}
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
