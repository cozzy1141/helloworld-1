package credbroker

import (
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// TestDecideCloneTier pins the clone recipe matrix. The decision runs after
// the token/entry/repo/op gate; it only judges the ref dimension and the
// promisor state, so the fixtures use bare grants with no live capability.
func TestDecideCloneTier(t *testing.T) {
	laneGrant := Grant{Entry: "git/github", Ops: []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/fix/*", "refs/heads/feat/*"}}
	mergeGrant := Grant{Entry: "git/github", Ops: []string{OpFetch, OpPush},
		MergeRef: MergeRefBeta}

	cases := []struct {
		name     string
		grant    Grant
		ref      string
		promisor PromisorState
		wantTier CloneTier
		wantArgs []string
		wantCode DenialCode
	}{
		{
			name:     "ordinary lane stays partial single-branch",
			grant:    laneGrant,
			ref:      "refs/heads/fix/lane-1",
			promisor: PromisorAvailable,
			wantTier: CloneTierLanePartial,
			wantArgs: []string{"--single-branch", "--no-tags", "--filter=blob:none", "--branch", "fix/lane-1"},
		},
		{
			name:     "merge grant gets full clone",
			grant:    mergeGrant,
			ref:      MergeRefBeta,
			wantTier: CloneTierMergeFull,
			wantArgs: []string{"--no-tags", "--branch", "beta"},
		},
		{
			name:     "integration ref without merge grant is rejected",
			grant:    Grant{Entry: "git/github", Ops: []string{OpFetch}, RefAllow: []string{"refs/heads/beta"}},
			ref:      MergeRefBeta,
			wantTier: CloneTierReject,
			wantCode: CodeProtectedRef,
		},
		{
			name:     "ref outside ref_allow is rejected",
			grant:    laneGrant,
			ref:      "refs/heads/other/lane",
			wantTier: CloneTierReject,
			wantCode: CodeScopeExceeded,
		},
		{
			name:     "protected ref outside ref_allow is rejected",
			grant:    laneGrant,
			ref:      "refs/heads/main",
			wantTier: CloneTierReject,
			wantCode: CodeProtectedRef,
		},
		{
			name: "ref_deny wins over ref_allow",
			grant: Grant{Entry: "git/github", Ops: []string{OpFetch},
				RefAllow: []string{"refs/heads/fix/*"}, RefDeny: []string{"refs/heads/fix/secret*"}},
			ref:      "refs/heads/fix/secret-1",
			wantTier: CloneTierReject,
			wantCode: CodeProtectedRef,
		},
		{
			name:     "revoked promisor downgrades lane to complete single-branch",
			grant:    laneGrant,
			ref:      "refs/heads/feat/lane-2",
			promisor: PromisorRevoked,
			wantTier: CloneTierSafeFull,
			wantArgs: []string{"--single-branch", "--no-tags", "--branch", "feat/lane-2"},
		},
		{
			name:     "revoked promisor keeps merge full",
			grant:    mergeGrant,
			ref:      MergeRefBeta,
			promisor: PromisorRevoked,
			wantTier: CloneTierMergeFull,
			wantArgs: []string{"--no-tags", "--branch", "beta"},
		},
		{
			name:     "malformed merge binding fails closed",
			grant:    Grant{Entry: "git/github", Ops: []string{OpFetch}, MergeRef: "refs/heads/main"},
			ref:      "refs/heads/main",
			wantTier: CloneTierReject,
			wantCode: CodeProtectedRef,
		},
		{
			name:     "empty ref is a bad request",
			grant:    laneGrant,
			ref:      "",
			wantTier: CloneTierReject,
			wantCode: CodeBadRequest,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			plan, denial := DecideCloneTier(tc.grant, tc.ref, tc.promisor)
			if plan.Tier != tc.wantTier {
				t.Fatalf("tier = %q, want %q (plan=%+v denial=%v)", plan.Tier, tc.wantTier, plan, denial)
			}
			if tc.wantArgs != nil && !reflect.DeepEqual(plan.Args, tc.wantArgs) {
				t.Fatalf("args = %v, want %v", plan.Args, tc.wantArgs)
			}
			if tc.wantCode != "" {
				if denial == nil {
					t.Fatalf("want denial %q, got nil (plan=%+v)", tc.wantCode, plan)
				}
				if denial.Code != tc.wantCode {
					t.Fatalf("denial code = %q, want %q (%v)", denial.Code, tc.wantCode, denial)
				}
				return
			}
			if denial != nil {
				t.Fatalf("unexpected denial: %v", denial)
			}
		})
	}
}

// TestCloneTierMergeNeverShallow guards the merge invariant independently of
// the exact arg list: no depth/filter/single-branch may appear.
func TestCloneTierMergeNeverShallow(t *testing.T) {
	g := Grant{Entry: "git/github", Ops: []string{OpFetch, OpPush}, MergeRef: MergeRefBeta}
	plan, denial := DecideCloneTier(g, MergeRefBeta, PromisorAvailable)
	if denial != nil {
		t.Fatalf("unexpected denial: %v", denial)
	}
	for _, a := range plan.Args {
		if a == "--depth" || a == "--single-branch" || a == "--filter=blob:none" || a == "--filter=tree:0" {
			t.Fatalf("merge plan must be full, got %v", plan.Args)
		}
	}
}

// TestCloneTierPromisorUnresolvedIsNotDefault pins the conservative default:
// when revocation state cannot be resolved, a lane must not get a promisor
// (partial) clone whose lazy fetches may be impossible.
func TestCloneTierPromisorUnresolvedIsNotDefault(t *testing.T) {
	g := Grant{Entry: "git/github", Ops: []string{OpFetch},
		RefAllow: []string{"refs/heads/fix/*"}}
	plan, denial := DecideCloneTier(g, "refs/heads/fix/lane", PromisorUnknown)
	if denial != nil {
		t.Fatalf("unexpected denial: %v", denial)
	}
	if plan.Tier != CloneTierSafeFull {
		t.Fatalf("tier = %q, want %q (unresolved revocation must not default to promisor)", plan.Tier, CloneTierSafeFull)
	}
	for _, a := range plan.Args {
		if a == "--filter=blob:none" || a == "--filter=tree:0" {
			t.Fatalf("unresolved promisor must not filter, got %v", plan.Args)
		}
	}
}

// deterministicBytes makes incompressible-enough fixture content so a full
// clone's pack is visibly larger than a blob:none clone's.
func deterministicBytes(seed int64, n int) []byte {
	r := rand.New(rand.NewSource(seed))
	b := make([]byte, n)
	_, _ = r.Read(b)
	return b
}

func trafficBytes(events []Event) int64 {
	var total int64
	for _, ev := range events {
		if ev.Event == "traffic.git" {
			total += ev.BytesOut
		}
	}
	return total
}

// TestCloneTierRealCloneBytesAndMergeNotShallow runs each decided recipe
// against a real relay and real git, then compares the S0 traffic.git downlink
// bytes. It also proves the merge recipe is not shallow and that a safe-full
// checkout has no missing objects.
func TestCloneTierRealCloneBytesAndMergeNotShallow(t *testing.T) {
	grant := Grant{Entry: "git/test", Ops: []string{OpFetch, OpPush},
		RefAllow: []string{"refs/heads/fix/*"}, MergeRef: MergeRefBeta}
	e := newE2E(t, []Grant{grant})

	// Seed the upstream directly (not through the relay): a branch with real
	// history, a lane branch, and two other branches with unique big blobs.
	seed := filepath.Join(t.TempDir(), "seed")
	e.mustRun("", "clone", "-q", e.bare, seed)
	for i := 0; i < 10; i++ {
		name := fmt.Sprintf("history-%02d.bin", i)
		if err := os.WriteFile(filepath.Join(seed, name), deterministicBytes(int64(100+i), 256*1024), 0o644); err != nil {
			t.Fatal(err)
		}
		e.mustRun(seed, "add", name)
		e.mustRun(seed, "commit", "-q", "-m", fmt.Sprintf("history %02d", i))
	}
	// Drop the big files from the tip while keeping them in history: a
	// blob:none checkout of the tip then needs almost nothing, while a full
	// clone still downloads the historical blobs.
	for i := 0; i < 10; i++ {
		e.mustRun(seed, "rm", "-q", fmt.Sprintf("history-%02d.bin", i))
	}
	e.mustRun(seed, "commit", "-q", "-m", "trim history from tip")
	if err := os.WriteFile(filepath.Join(seed, "tip.txt"), []byte("small tip\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	e.mustRun(seed, "add", "tip.txt")
	e.mustRun(seed, "commit", "-q", "-m", "small tip")
	e.mustRun(seed, "push", "-q", "origin", "HEAD:refs/heads/main")

	e.mustRun(seed, "checkout", "-q", "-b", "fix/clone-tier", "main")
	if err := os.WriteFile(filepath.Join(seed, "lane.txt"), []byte("lane\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	e.mustRun(seed, "add", "lane.txt")
	e.mustRun(seed, "commit", "-q", "-m", "lane tip")
	e.mustRun(seed, "push", "-q", "origin", "HEAD:refs/heads/fix/clone-tier")

	e.mustRun(seed, "checkout", "-q", "-b", "beta", "main")
	if err := os.WriteFile(filepath.Join(seed, "beta-only.bin"), deterministicBytes(777, 1024*1024), 0o644); err != nil {
		t.Fatal(err)
	}
	e.mustRun(seed, "add", "beta-only.bin")
	e.mustRun(seed, "commit", "-q", "-m", "beta blob")
	e.mustRun(seed, "push", "-q", "origin", "HEAD:refs/heads/beta")

	e.mustRun(seed, "checkout", "-q", "-b", "release/other", "main")
	if err := os.WriteFile(filepath.Join(seed, "other-only.bin"), deterministicBytes(888, 1024*1024), 0o644); err != nil {
		t.Fatal(err)
	}
	e.mustRun(seed, "add", "other-only.bin")
	e.mustRun(seed, "commit", "-q", "-m", "other blob")
	e.mustRun(seed, "push", "-q", "origin", "HEAD:refs/heads/release/other")

	lanePlan, d := DecideCloneTier(grant, "refs/heads/fix/clone-tier", PromisorAvailable)
	if d != nil {
		t.Fatalf("lane plan denied: %v", d)
	}
	safePlan, d := DecideCloneTier(grant, "refs/heads/fix/clone-tier", PromisorRevoked)
	if d != nil {
		t.Fatalf("safe plan denied: %v", d)
	}
	mergePlan, d := DecideCloneTier(grant, MergeRefBeta, PromisorAvailable)
	if d != nil {
		t.Fatalf("merge plan denied: %v", d)
	}

	clone := func(name string, plan ClonePlan) (string, int64) {
		before := trafficBytes(e.events())
		dir := filepath.Join(t.TempDir(), name)
		args := append([]string{"clone", "-q"}, plan.Args...)
		args = append(args, e.url, dir)
		out, err := e.runWithEnv("", []string{
			"GIT_CONFIG_COUNT=1",
			"GIT_CONFIG_KEY_0=http.extraHeader",
			"GIT_CONFIG_VALUE_0=Authorization: Bearer " + e.token,
		}, args...)
		if err != nil {
			t.Fatalf("real clone %s %v failed: %v\n%s", name, plan.Args, err, out)
		}
		return dir, trafficBytes(e.events()) - before
	}

	laneDir, laneBytes := clone("lane-partial", lanePlan)
	safeDir, safeBytes := clone("safe-full", safePlan)
	mergeDir, mergeBytes := clone("merge-full", mergePlan)
	t.Logf("real clone downlink bytes: lane-partial=%d safe-full=%d merge-full=%d", laneBytes, safeBytes, mergeBytes)

	if laneBytes >= safeBytes {
		t.Fatalf("blob:none clone (%d bytes) did not save downlink vs full history (%d bytes)", laneBytes, safeBytes)
	}
	if laneBytes >= mergeBytes {
		t.Fatalf("lane clone (%d bytes) did not save downlink vs merge clone (%d bytes)", laneBytes, mergeBytes)
	}
	if safeBytes >= mergeBytes {
		t.Fatalf("single-branch full clone (%d bytes) did not save downlink vs all-branch merge clone (%d bytes)", safeBytes, mergeBytes)
	}

	shallow := func(dir string) string {
		return strings.TrimSpace(mustStdout(t, dir, e, "rev-parse", "--is-shallow-repository"))
	}
	if got := shallow(mergeDir); got != "false" {
		t.Fatalf("merge clone is shallow=%s; merge/ancestry must never run shallow", got)
	}
	if got := shallow(laneDir); got != "false" {
		t.Fatalf("blob:none lane clone must not be shallow, got %s", got)
	}
	if got := strings.TrimSpace(mustStdout(t, laneDir, e, "config", "--get", "remote.origin.promisor")); got != "true" {
		t.Fatalf("lane partial clone promisor = %q, want true", got)
	}
	if got := strings.TrimSpace(mustStdout(t, laneDir, e, "config", "--get", "remote.origin.partialclonefilter")); got != "blob:none" {
		t.Fatalf("lane partial clone filter = %q, want blob:none", got)
	}
	if out, err := e.run(safeDir, "config", "--get", "remote.origin.promisor"); err == nil {
		t.Fatalf("safe-full clone kept a promisor remote: %s", out)
	}
	if _, err := e.run(laneDir, "rev-parse", "--verify", "origin/main"); err == nil {
		t.Fatal("single-branch lane clone fetched another branch")
	}
	mustStdout(t, mergeDir, e, "rev-parse", "--verify", "origin/main")
	mustStdout(t, mergeDir, e, "rev-parse", "--verify", "origin/beta")
	if out, err := e.run(safeDir, "fsck", "--no-dangling", "--no-progress"); err != nil {
		t.Fatalf("safe-full clone is incomplete: %v\n%s", err, out)
	}
}
