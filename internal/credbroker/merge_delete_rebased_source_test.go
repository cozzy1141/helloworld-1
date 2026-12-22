package credbroker

import (
	"strings"
	"testing"
)

// TestE2EMergeLaneRebasedSourceDeleteDenied reproduces the current-production
// merge-lane source-cleanup failure end to end with a synthetic branch:
//
//   - the lane capability has the production merge-grant shape
//     (ref_allow fix/feat/beta/crawl, merge_ref=beta, delete=false);
//   - the merge lane rebases the source branch onto beta, merges the rewritten
//     tip into beta, and then deletes the ORIGINAL remote source ref.
//
// The static capability/policy gate admits that delete; the relay's live
// ancestry proof refuses it because the original remote tip is not an ancestor
// of beta after the rewrite. This is a workflow/invocation-shape failure, not a
// missing delete grant. The second half pins the minimal invocation cut:
// preserving the original remote tip as a merge parent makes the same delete
// succeed with the same delete-less capability.
func TestE2EMergeLaneRebasedSourceDeleteDenied(t *testing.T) {
	e := newE2E(t, []Grant{{
		Entry:    "git/test",
		Ops:      []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/fix/*", "refs/heads/feat/*", "refs/heads/beta", "refs/heads/crawl/*"},
		MergeRef: MergeRefBeta,
	}})
	work := e.clone("work")

	// Move beta ahead of the source branch base so rebasing the source
	// rewrites every source commit SHA.
	e.mustRun(work, "checkout", "-q", "-b", "beta", "origin/main")
	e.commit(work, "BASE.md", "beta base\n", "beta base")
	e.mustRun(work, "push", "-q", e.bare, "HEAD:refs/heads/beta")

	// Create the lane source branch remotely through the relay.
	e.mustRun(work, "checkout", "-q", "-b", "fix/rebased", "origin/main")
	e.commit(work, "R1.md", "r1\n", "R1")
	e.commit(work, "R2.md", "r2\n", "R2")
	if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:refs/heads/fix/rebased")...); err != nil {
		t.Fatalf("create source branch: %v\n%s", err, out)
	}
	originalTip := e.bareRev("refs/heads/fix/rebased")

	// Merge-lane invocation bug (MERGE-BRIDGE-FO shape): rebase the local
	// source branch onto beta, merge that rewritten tip into beta, then leave
	// the remote source ref pointing at the pre-rebase commits.
	e.mustRun(work, "rebase", "-q", "beta")
	rewrittenTip := strings.TrimSpace(e.mustRun(work, "rev-parse", "HEAD"))
	if rewrittenTip == originalTip {
		t.Fatal("fixture failed to rewrite the source tip")
	}
	e.mustRun(work, "checkout", "-q", "beta")
	e.mustRun(work, "merge", "-q", "--no-ff", "-m", "merge rebased source", "fix/rebased")
	e.mustRun(work, "push", "-q", e.bare, "HEAD:refs/heads/beta")
	if _, err := e.run(work, "merge-base", "--is-ancestor", originalTip, "refs/heads/beta"); err == nil {
		t.Fatal("fixture broken: original source tip unexpectedly became a beta ancestor")
	}

	// Post-merge delete fails at checkAncestry (not at grant/policy).
	out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "refs/heads/fix/rebased")...)
	if err == nil {
		t.Fatalf("rewritten source delete unexpectedly succeeded:\n%s", out)
	}
	t.Logf("raw git delete failure: %s", strings.TrimSpace(out))
	ev := e.lastDeny()
	if ev == nil || ev.Code != string(CodeDeleteDenied) || ev.Scope != "refs/heads/fix/rebased" {
		t.Fatalf("want delete-denied on refs/heads/fix/rebased, got %+v", ev)
	}
	if got := e.bareRev("refs/heads/fix/rebased"); got != originalTip {
		t.Fatalf("source ref moved after denial: %s != %s", got, originalTip)
	}

	// Minimal invocation-shape cut: record the ORIGINAL remote source tip as a
	// merge parent while keeping the already-verified beta tree. The delete
	// then succeeds with the same delete-less capability.
	e.mustRun(work, "merge", "-q", "--no-ff", "-s", "ours", "-m", "record original source tip ancestry", originalTip)
	e.mustRun(work, "push", "-q", e.bare, "HEAD:refs/heads/beta")
	if _, err := e.run(work, "merge-base", "--is-ancestor", originalTip, "refs/heads/beta"); err != nil {
		t.Fatalf("original source tip is still not a beta ancestor: %v", err)
	}
	if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "refs/heads/fix/rebased")...); err != nil {
		t.Fatalf("delete after preserving original source tip failed: %v\n%s", err, out)
	}
	if got := e.bareRev("refs/heads/fix/rebased"); got != "" {
		t.Fatalf("source ref still present after successful delete: %s", got)
	}
}
