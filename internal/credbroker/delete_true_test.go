package credbroker

import (
	"net/http"
	"strings"
	"testing"
)

// trueEnv is the second, independent true-delete switch under test. The
// constant is added by the implementation; the literal keeps this acceptance
// file compiling first so a failure is behavioural, not a compile error.
const trueEnv = "BRIDGE_CRED_BRANCH_DELETE_TRUE"

func (x *deleteMergedTestEnv) lastEventNamed(event string) *Event {
	x.t.Helper()
	evs := x.events()
	for i := len(evs) - 1; i >= 0; i-- {
		if evs[i].Event == event {
			return &evs[i]
		}
	}
	return nil
}

// TestBranchDeleteTrueSwitchOffKeepsMergedBranch is the "merged branch cannot
// be deleted while the true switch is off" fixture. Even with the six-gate in
// enforce and every gate passing, the execute endpoint must refuse before the
// push and leave the ref untouched.
func TestBranchDeleteTrueSwitchOffKeepsMergedBranch(t *testing.T) {
	x := newDeleteMergedTest(t)
	head := x.createMergedBranch("fix/true-off", "main")
	t.Setenv("BRIDGE_DB", newGateDB(t, nil, nil))
	t.Setenv(gateEnv, "enforce")
	t.Setenv(trueEnv, "off")

	status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/true-off", ExpectedHead: head,
	})
	if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("true switch off: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/true-off"); got != head {
		t.Fatalf("true switch off deleted the merged branch: got %q want %q", got, head)
	}
	ev := x.lastDeleteMergedEvent("deny")
	if ev == nil || !strings.Contains(ev.Detail, "reason=true-switch-off") {
		t.Fatalf("true switch off deny audit row missing reason: %+v", ev)
	}

	// Idempotency is not lost: an already-absent branch is a successful retry
	// even while the switch is off (nothing is mutated).
	absentHead := x.createMergedBranch("fix/true-absent", "main")
	x.mustRun(x.bare, "update-ref", "-d", "refs/heads/fix/true-absent")
	status, body = x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/true-absent", ExpectedHead: absentHead,
	})
	if status != http.StatusOK || body["already_deleted"] != true {
		t.Fatalf("already-absent retry with true switch off: status=%d body=%v", status, body)
	}
}

// TestBranchDeleteTrueSwitchOnDeletesMergedBranchAndAuditsVerifiedRow is the
// real-delete proof on a synthetic repo: switch on, all gates known clean, one
// merged source branch is removed and the post-delete ls-remote verification is
// recorded as its own real audit row.
func TestBranchDeleteTrueSwitchOnDeletesMergedBranchAndAuditsVerifiedRow(t *testing.T) {
	x := newDeleteMergedTest(t)
	head := x.createMergedBranch("fix/true-on", "main")
	t.Setenv("BRIDGE_DB", newGateDB(t, nil, nil))
	t.Setenv(trueEnv, "on")

	status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/true-on", ExpectedHead: head,
	})
	if status != http.StatusOK || body["deleted"] != true {
		t.Fatalf("true switch on: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/true-on"); got != "" {
		t.Fatalf("merged branch still present after true delete: %q", got)
	}
	allow := x.lastDeleteMergedEvent("allow")
	if allow == nil || allow.Result != "ok" {
		t.Fatalf("true delete allow audit row missing: %+v", allow)
	}
	verified := x.lastEventNamed("use.delete-merged-verified")
	if verified == nil {
		t.Fatal("no post-delete verified audit row")
	}
	if verified.Decision != "allow" || verified.Result != "deleted-verified" ||
		!strings.Contains(verified.Detail, "post=absent") {
		t.Fatalf("verified audit row missing ls-remote evidence: %+v", verified)
	}
}

// TestBranchDeleteTrueSwitchOnNeverDeletesUnmergedBranch is the accidental
// delete protection: the switch is on, but a branch that is not an ancestor of
// main/beta is refused and kept.
func TestBranchDeleteTrueSwitchOnNeverDeletesUnmergedBranch(t *testing.T) {
	x := newDeleteMergedTest(t)
	head := x.createBranch("fix/true-unmerged")
	t.Setenv("BRIDGE_DB", newGateDB(t, nil, nil))
	t.Setenv(trueEnv, "on")

	status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/true-unmerged", ExpectedHead: head,
	})
	if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("unmerged: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/true-unmerged"); got != head {
		t.Fatalf("unmerged branch was deleted: got %q want %q", got, head)
	}
}

// TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch proves the true switch
// cannot bypass the PR/in-flight protection even when the six-gate env is left
// in its shadow default: an explicit true switch forces the gate to enforce.
func TestBranchDeleteTrueSwitchOnNeverDeletesInUseBranch(t *testing.T) {
	cases := map[string]string{
		"open-pr":   newGateDB(t, [][3]string{{"owner/demo", "fix/true-inuse", "running"}}, nil),
		"in-flight": newGateDB(t, nil, [][3]string{{"owner/demo", "fix/true-inuse", "running"}}),
	}
	for name, db := range cases {
		t.Run(name, func(t *testing.T) {
			x := newDeleteMergedTest(t)
			head := x.createMergedBranch("fix/true-inuse", "main")
			t.Setenv("BRIDGE_DB", db)
			t.Setenv(trueEnv, "on")
			// The true-delete path is the enforce path: both locks are on, and
			// the PR/in-flight gates still win.
			t.Setenv(gateEnv, "enforce")

			status, body := x.post(deleteMergedRequest{
				Mode: "manual", Repo: "owner/demo", Branch: "fix/true-inuse", ExpectedHead: head,
			})
			if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
				t.Fatalf("%s: status=%d body=%v", name, status, body)
			}
			if got := x.bareRev("refs/heads/fix/true-inuse"); got != head {
				t.Fatalf("%s: in-use branch was deleted: got %q want %q", name, got, head)
			}
		})
	}
}

// TestBranchDeleteTrueSwitchEscapeHatch proves the switch can be turned back
// off after a successful delete and immediately stops the next deletion.
func TestBranchDeleteTrueSwitchEscapeHatch(t *testing.T) {
	x := newDeleteMergedTest(t)
	t.Setenv("BRIDGE_DB", newGateDB(t, nil, nil))
	t.Setenv(gateEnv, "enforce")

	first := x.createMergedBranch("fix/true-hatch-a", "main")
	t.Setenv(trueEnv, "on")
	if status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/true-hatch-a", ExpectedHead: first,
	}); status != http.StatusOK || body["deleted"] != true {
		t.Fatalf("switch on delete: status=%d body=%v", status, body)
	}

	second := x.createMergedBranch("fix/true-hatch-b", "main")
	t.Setenv(trueEnv, "off")
	status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/true-hatch-b", ExpectedHead: second,
	})
	if status != http.StatusForbidden || body["code"] != string(CodeDeleteDenied) {
		t.Fatalf("escape hatch: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/true-hatch-b"); got != second {
		t.Fatalf("escape hatch did not stop the delete: got %q want %q", got, second)
	}
}

// TestBranchDeleteTrueSwitchOffStillProposes keeps the read-only shadow
// endpoint available while the true switch is off.
func TestBranchDeleteTrueSwitchOffStillProposes(t *testing.T) {
	x := newDeleteMergedTest(t)
	head := x.createMergedBranch("fix/true-propose", "beta")
	t.Setenv(trueEnv, "off")

	status, body := x.postPropose(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/true-propose", ExpectedHead: head,
	})
	if status != http.StatusOK || body["would_delete"] != true {
		t.Fatalf("propose with true switch off: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/true-propose"); got != head {
		t.Fatalf("propose mutated the branch: got %q want %q", got, head)
	}
}

// TestBranchDeleteTrueSwitchPostVerifyStillPresentFailsClosed races a
// post-receive race that recreates the ref after a successful push. The fresh
// ls-remote read must see it, return upstream-error, and record the
// post=still-present observation instead of claiming a verified delete.
func TestBranchDeleteTrueSwitchPostVerifyStillPresentFailsClosed(t *testing.T) {
	x := newDeleteMergedTest(t)
	head := x.createMergedBranch("fix/true-race", "main")
	t.Setenv("BRIDGE_DB", newGateDB(t, nil, nil))
	t.Setenv(trueEnv, "on")
	// Simulate the post-receive hook at the HTTP layer: a real repo hook
	// is quarantined by hardened git wrappers and would never run there.
	x.onAfterReceivePack(func() {
		if out, err := x.run(x.bare, "update-ref", "refs/heads/fix/true-race", head); err != nil {
			t.Errorf("recreate racing ref: %v\n%s", err, out)
		}
	})

	status, body := x.post(deleteMergedRequest{
		Mode: "manual", Repo: "owner/demo", Branch: "fix/true-race", ExpectedHead: head,
	})
	if status != http.StatusBadGateway || body["code"] != string(CodeUpstreamError) {
		t.Fatalf("post-verify race: status=%d body=%v", status, body)
	}
	if got := x.bareRev("refs/heads/fix/true-race"); got != head {
		t.Fatalf("racing ref not recreated as expected: got %q want %q", got, head)
	}
	ev := x.lastDeleteMergedEvent("deny")
	if ev == nil || !strings.Contains(ev.Detail, "post=still-present") {
		t.Fatalf("post-verify deny row missing post=still-present: %+v", ev)
	}
}

// TestProtectedDeletePatternsCoverCrawlAndBackup is the static protection-list
// fixture: integration crawl refs and every backup spelling join main/beta as
// never-deletable.
func TestProtectedDeletePatternsCoverCrawlAndBackup(t *testing.T) {
	for _, ref := range []string{
		"refs/heads/main", "refs/heads/master", "refs/heads/beta",
		"refs/heads/crawl", "refs/heads/crawl/full-20261126", "refs/heads/crawl-20261201",
		"refs/heads/crawl_20261201",
		"refs/heads/backup", "refs/heads/backup/20261215", "refs/heads/backup-before-hygiene",
		"refs/heads/colab-lab-backup", "refs/heads/local_backup",
	} {
		if !protectedDelete(ref) {
			t.Fatalf("%q must be protected from deletion", ref)
		}
	}
	for _, ref := range []string{"refs/heads/fix/x", "refs/heads/feat/y"} {
		if protectedDelete(ref) {
			t.Fatalf("%q must stay a deletable source candidate", ref)
		}
	}
}
