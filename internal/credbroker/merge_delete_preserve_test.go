package credbroker

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/branchcleanup"
)

// authRunner adds the capability token as an HTTP header, the same shape a
// credential helper would supply, without putting the token in a file or a
// committed config.
type authRunner struct {
	token string
	git   branchcleanup.GitRunner
}

func (a authRunner) Run(ctx context.Context, dir string, args ...string) branchcleanup.CmdResult {
	full := append([]string{"-c", "http.extraHeader=Authorization: Bearer " + a.token}, args...)
	return a.git.Run(ctx, dir, full...)
}

// TestE2EMergeLaneRebasedSourcePreserveThenDeleteGranted is the acceptance path
// for the checkpoint failure: the rebased-source delete is denied with 403 by
// the live ancestry proof, branch preserve records the original tip as an
// ancestry-only merge parent through the real broker, and the same delete-less
// capability then deletes the source. The JSONL writer/reader and the
// reconciliation pass are exercised against the real upstream refs.
func TestE2EMergeLaneRebasedSourcePreserveThenDeleteGranted(t *testing.T) {
	e := newE2E(t, []Grant{{
		Entry:    "git/test",
		Ops:      []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/fix/*", "refs/heads/feat/*", "refs/heads/beta", "refs/heads/crawl/*"},
		MergeRef: MergeRefBeta,
	}})
	work := e.clone("work")
	e.mustRun(work, "config", "user.name", "lane-test")
	e.mustRun(work, "config", "user.email", "lane-test@controller.invalid")
	runner := authRunner{token: e.token}

	// Beta moves ahead so rebasing the source rewrites every source SHA.
	e.mustRun(work, "checkout", "-q", "-b", "beta", "origin/main")
	e.commit(work, "BASE.md", "beta base\n", "beta base")
	e.mustRun(work, "push", "-q", e.bare, "HEAD:refs/heads/beta")

	e.mustRun(work, "checkout", "-q", "-b", "fix/rebased", "origin/main")
	e.commit(work, "R1.md", "r1\n", "R1")
	e.commit(work, "R2.md", "r2\n", "R2")
	if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "HEAD:refs/heads/fix/rebased")...); err != nil {
		t.Fatalf("create source branch: %v\n%s", err, out)
	}
	originalTip := e.bareRev("refs/heads/fix/rebased")

	// Merge-lane invocation bug: rebase, merge the rewritten tip, leave the
	// remote source ref on the pre-rebase commits.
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

	// Fail first: the real broker denies the delete (403 at the git layer).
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

	// Protected refs are never deleted, even when they are in the grant.
	betaTip := e.bareRev("refs/heads/beta")
	if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "refs/heads/beta")...); err == nil {
		t.Fatalf("protected beta delete unexpectedly succeeded:\n%s", out)
	}
	if got := e.bareRev("refs/heads/beta"); got != betaTip {
		t.Fatalf("beta moved after protected delete attempt: %s != %s", got, betaTip)
	}

	// Fix: record the original tip as an ancestry-only merge parent. The
	// broker accepts the fast-forward beta update and the source is then a
	// real ancestor.
	record := filepath.Join(t.TempDir(), "preserve", "ledger.jsonl")
	preserved, err := branchcleanup.Preserve(context.Background(), branchcleanup.PreserveOptions{
		Dir: work, Remote: "origin", SourceBranch: "fix/rebased",
		IntegrationRef: "beta", RewrittenHead: rewrittenTip,
		Apply: true, RecordPath: record, Runner: runner,
	})
	if err != nil {
		t.Fatalf("preserve: %v", err)
	}
	if preserved.Status != branchcleanup.StatusPreserveApplied || !preserved.Applied || preserved.AfterTip == "" {
		t.Fatalf("preserve result: %+v", preserved)
	}
	if got := e.bareRev("refs/heads/beta"); got != preserved.AfterTip {
		t.Fatalf("beta tip %s != preserved tip %s", got, preserved.AfterTip)
	}
	if _, err := e.run(e.bare, "merge-base", "--is-ancestor", originalTip, preserved.AfterTip); err != nil {
		t.Fatalf("original source tip is still not a beta ancestor: %v", err)
	}

	// Writer -> reader -> reconcile against live refs.
	recs, err := branchcleanup.ReadPreserveRecords(record)
	if err != nil || len(recs) != 1 || recs[0].Kind != branchcleanup.RecordKindPreserveApplied {
		t.Fatalf("preserve ledger: %v %+v", err, recs)
	}
	rec, err := branchcleanup.ReconcilePreserve(context.Background(), branchcleanup.PreserveReconcileOptions{
		Dir: work, Remote: "origin", RecordPath: record, Runner: runner,
	})
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if !rec.OK || len(rec.Entries) != 1 || rec.Entries[0].Status != branchcleanup.StatusPreserveReconcileDeletable {
		t.Fatalf("reconcile before delete: %+v", rec)
	}

	// The same delete-less capability now succeeds.
	if out, err := e.run(work, append(authArgs(e.token), "push", "-q", "origin", "--delete", "refs/heads/fix/rebased")...); err != nil {
		t.Fatalf("delete after preserving original source tip failed: %v\n%s", err, out)
	}
	if got := e.bareRev("refs/heads/fix/rebased"); got != "" {
		t.Fatalf("source ref still present after successful delete: %s", got)
	}
	rec, err = branchcleanup.ReconcilePreserve(context.Background(), branchcleanup.PreserveReconcileOptions{
		Dir: work, Remote: "origin", RecordPath: record, Runner: runner,
	})
	if err != nil {
		t.Fatalf("reconcile after delete: %v", err)
	}
	if !rec.OK || len(rec.Entries) != 1 || rec.Entries[0].Status != branchcleanup.StatusPreserveReconcileResolved {
		t.Fatalf("reconcile after delete: %+v", rec)
	}
}
