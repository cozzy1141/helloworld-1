package branchcleanup

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

type preserveFixture struct {
	root           string
	remote         string
	work           string
	sourceTip      string
	rewrittenTip   string
	integrationTip string
}

// newPreserveFixture builds the production shape in a real bare remote:
// source was rebased onto beta and the rewritten tip was merged, while the
// remote source ref still points at the pre-rebase tip.
func newPreserveFixture(t *testing.T) preserveFixture {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	root := t.TempDir()
	f := preserveFixture{root: root, remote: filepath.Join(root, "remote.git"), work: filepath.Join(root, "work")}
	for _, d := range []string{f.remote, f.work} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	runGitTest(t, f.remote, "init", "--bare", "-q")
	runGitTest(t, f.work, "init", "-q")
	runGitTest(t, f.work, "config", "user.name", "preserve-test")
	runGitTest(t, f.work, "config", "user.email", "preserve@example.invalid")
	write := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(f.work, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("base.txt", "base\n")
	runGitTest(t, f.work, "add", "base.txt")
	runGitTest(t, f.work, "commit", "-q", "-m", "base")
	runGitTest(t, f.work, "branch", "-M", "main")
	runGitTest(t, f.work, "remote", "add", "origin", f.remote)
	runGitTest(t, f.work, "push", "-q", "origin", "main")

	// Beta moves ahead so rebasing rewrites every source SHA.
	runGitTest(t, f.work, "checkout", "-q", "-b", "beta", "main")
	write("beta.txt", "beta\n")
	runGitTest(t, f.work, "add", "beta.txt")
	runGitTest(t, f.work, "commit", "-q", "-m", "beta base")
	runGitTest(t, f.work, "push", "-q", "origin", "beta")

	runGitTest(t, f.work, "checkout", "-q", "-b", "fix/rebased", "main")
	write("r1.txt", "r1\n")
	runGitTest(t, f.work, "add", "r1.txt")
	runGitTest(t, f.work, "commit", "-q", "-m", "R1")
	write("r2.txt", "r2\n")
	runGitTest(t, f.work, "add", "r2.txt")
	runGitTest(t, f.work, "commit", "-q", "-m", "R2")
	runGitTest(t, f.work, "push", "-q", "origin", "fix/rebased")
	f.sourceTip = strings.TrimSpace(runGitTest(t, f.work, "rev-parse", "HEAD"))

	runGitTest(t, f.work, "rebase", "-q", "beta")
	f.rewrittenTip = strings.TrimSpace(runGitTest(t, f.work, "rev-parse", "HEAD"))
	if f.rewrittenTip == f.sourceTip {
		t.Fatal("fixture failed to rewrite the source tip")
	}
	runGitTest(t, f.work, "checkout", "-q", "beta")
	runGitTest(t, f.work, "merge", "-q", "--no-ff", "-m", "merge rebased source", "fix/rebased")
	runGitTest(t, f.work, "push", "-q", "origin", "beta")
	f.integrationTip = strings.TrimSpace(runGitTest(t, f.work, "rev-parse", "beta"))
	if _, err := runGitAllowErr(t, f.work, "merge-base", "--is-ancestor", f.sourceTip, "refs/heads/beta"); err == nil {
		t.Fatal("fixture broken: original source tip unexpectedly became a beta ancestor")
	}
	return f
}

func runGitAllowErr(t *testing.T, dir string, args ...string) (string, error) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.invalid",
		"GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.invalid",
	)
	out, err := cmd.CombinedOutput()
	return string(out), err
}

func TestPreserveGitFixtureRewrittenMergedThenCleanup(t *testing.T) {
	f := newPreserveFixture(t)
	record := filepath.Join(f.root, "ledger", "preserve.jsonl")

	// Before preserve, cleanup correctly refuses: the original tip is not an
	// ancestor even though the source work is integrated.
	pre, err := Cleanup(context.Background(), Options{
		Dir: f.work, Remote: "origin", SourceBranch: "fix/rebased", IntegrationRef: "beta",
	})
	if err != nil {
		t.Fatalf("cleanup before preserve: %v", err)
	}
	if pre.Status != StatusSkippedNotMerged {
		t.Fatalf("cleanup before preserve must be skipped-not-merged, got %+v", pre)
	}

	plan, err := Preserve(context.Background(), PreserveOptions{
		Dir: f.work, Remote: "origin", SourceBranch: "fix/rebased",
		IntegrationRef: "beta", RewrittenHead: f.rewrittenTip, RecordPath: record,
	})
	if err != nil {
		t.Fatalf("plan: %v", err)
	}
	if plan.Status != StatusPreservePlanned || !plan.PatchesApplied || plan.Applied || plan.MergeCommit == "" {
		t.Fatalf("unexpected plan: %+v", plan)
	}
	recs, err := ReadPreserveRecords(record)
	if err != nil || len(recs) != 1 || recs[0].Kind != RecordKindPreservePlanned {
		t.Fatalf("planned record: %v %+v", err, recs)
	}

	applied, err := Preserve(context.Background(), PreserveOptions{
		Dir: f.work, Remote: "origin", SourceBranch: "fix/rebased",
		IntegrationRef: "beta", RewrittenHead: f.rewrittenTip,
		Apply: true, RecordPath: record,
	})
	if err != nil {
		t.Fatalf("apply: %v", err)
	}
	if applied.Status != StatusPreserveApplied || !applied.Applied || applied.AfterTip != applied.MergeCommit {
		t.Fatalf("unexpected apply: %+v", applied)
	}
	if applied.AfterTip == f.integrationTip {
		t.Fatalf("integration tip did not move: %s", applied.AfterTip)
	}

	rec, err := ReconcilePreserve(context.Background(), PreserveReconcileOptions{
		Dir: f.work, Remote: "origin", RecordPath: record,
	})
	if err != nil {
		t.Fatalf("reconcile: %v", err)
	}
	if !rec.OK || rec.ExitCode() != ExitOK || len(rec.Entries) != 1 ||
		rec.Entries[0].Status != StatusPreserveReconcileDeletable || !rec.Entries[0].SourceAncestor {
		t.Fatalf("reconcile before cleanup: %+v", rec)
	}

	clean, err := Cleanup(context.Background(), Options{
		Dir: f.work, Remote: "origin", SourceBranch: "fix/rebased", IntegrationRef: "beta",
	})
	if err != nil {
		t.Fatalf("cleanup after preserve: %v", err)
	}
	if clean.Status != StatusDeleted || !clean.VerifiedAbsent || clean.ExitCode() != ExitOK {
		t.Fatalf("cleanup after preserve: %+v", clean)
	}

	rec, err = ReconcilePreserve(context.Background(), PreserveReconcileOptions{
		Dir: f.work, Remote: "origin", RecordPath: record,
	})
	if err != nil {
		t.Fatalf("reconcile after cleanup: %v", err)
	}
	if !rec.OK || len(rec.Entries) != 1 || rec.Entries[0].Status != StatusPreserveReconcileResolved {
		t.Fatalf("reconcile after cleanup: %+v", rec)
	}

	again, err := Preserve(context.Background(), PreserveOptions{
		Dir: f.work, Remote: "origin", SourceBranch: "fix/rebased", IntegrationRef: "beta",
		RewrittenHead: f.rewrittenTip,
	})
	if err != nil || again.Status != StatusPreserveSourceAbsent || !again.OK {
		t.Fatalf("preserve after cleanup: %+v %v", again, err)
	}
}

func TestPreserveRefusesUnprovenRewrite(t *testing.T) {
	f := newPreserveFixture(t)
	ctx := context.Background()

	// Rewritten head not contained in the live integration tip.
	if res, err := Preserve(ctx, PreserveOptions{
		Dir: f.work, Remote: "origin", SourceBranch: "fix/rebased",
		IntegrationRef: "beta", RewrittenHead: f.sourceTip,
	}); err != nil || res.Status != StatusPreserveRefused {
		t.Fatalf("non-integrated rewritten head must be refused: %+v %v", res, err)
	}

	// A source commit that is not patch-equivalent in the rewritten head.
	runGitTest(t, f.work, "checkout", "-q", "fix/rebased")
	if err := os.WriteFile(filepath.Join(f.work, "extra.txt"), []byte("extra\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGitTest(t, f.work, "add", "extra.txt")
	runGitTest(t, f.work, "commit", "-q", "-m", "extra unmerged")
	runGitTest(t, f.work, "push", "-q", "--force", "origin", "fix/rebased")
	if res, err := Preserve(ctx, PreserveOptions{
		Dir: f.work, Remote: "origin", SourceBranch: "fix/rebased",
		IntegrationRef: "beta", RewrittenHead: f.rewrittenTip,
	}); err != nil || res.Status != StatusPreserveRefused || !strings.Contains(res.Reason, "patch-equivalent") {
		t.Fatalf("unapplied source commit must be refused: %+v %v", res, err)
	}

	// Protected source and trunk integration are refused before any git call.
	if res, err := Preserve(ctx, PreserveOptions{
		Dir: f.work, SourceBranch: "live/prod", IntegrationRef: "beta", RewrittenHead: f.rewrittenTip,
	}); err != nil || res.Status != StatusPreserveRefused {
		t.Fatalf("protected source must be refused: %+v %v", res, err)
	}
	if res, err := Preserve(ctx, PreserveOptions{
		Dir: f.work, SourceBranch: "fix/rebased", IntegrationRef: "main", RewrittenHead: f.rewrittenTip,
	}); err != nil || res.Status != StatusPreserveRefused {
		t.Fatalf("trunk integration must be refused: %+v %v", res, err)
	}
}

func TestPreserveRecordsReaderAndStaleReconcile(t *testing.T) {
	f := newPreserveFixture(t)
	record := filepath.Join(f.root, "preserve.jsonl")
	ctx := context.Background()
	if _, err := Preserve(ctx, PreserveOptions{
		Dir: f.work, Remote: "origin", SourceBranch: "fix/rebased",
		IntegrationRef: "beta", RewrittenHead: f.rewrittenTip, Apply: true, RecordPath: record,
	}); err != nil {
		t.Fatal(err)
	}

	// Rewind beta: the recorded ancestry merge is no longer in the live tip.
	runGitTest(t, f.work, "push", "-q", "--force", "origin", f.integrationTip+":refs/heads/beta")
	res, err := ReconcilePreserve(ctx, PreserveReconcileOptions{
		Dir: f.work, Remote: "origin", RecordPath: record,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.OK || res.ExitCode() != ExitPending || len(res.Entries) != 1 ||
		res.Entries[0].Status != StatusPreserveReconcileStale {
		t.Fatalf("stale reconcile: %+v", res)
	}

	if _, err := ReadPreserveRecords(filepath.Join(f.root, "missing.jsonl")); err != nil {
		t.Fatalf("missing ledger must read as empty: %v", err)
	}
	bad := filepath.Join(f.root, "bad.jsonl")
	if err := os.WriteFile(bad, []byte("{not json}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReadPreserveRecords(bad); err == nil || !strings.Contains(err.Error(), "bad.jsonl:1") {
		t.Fatalf("malformed record must name file:line, got %v", err)
	}
}
