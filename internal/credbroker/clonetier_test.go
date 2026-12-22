package credbroker

import (
	"reflect"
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
		name            string
		grant           Grant
		ref             string
		promisorRevoked bool
		wantTier        CloneTier
		wantArgs        []string
		wantCode        DenialCode
	}{
		{
			name:     "ordinary lane stays partial single-branch",
			grant:    laneGrant,
			ref:      "refs/heads/fix/lane-1",
			wantTier: CloneTierLanePartial,
			wantArgs: []string{"--single-branch", "--no-tags", "--filter=blob:none", "--branch", "refs/heads/fix/lane-1"},
		},
		{
			name:     "merge grant gets full clone",
			grant:    mergeGrant,
			ref:      MergeRefBeta,
			wantTier: CloneTierMergeFull,
			wantArgs: []string{"--no-tags", "--branch", MergeRefBeta},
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
			name:            "revoked promisor downgrades lane to complete single-branch",
			grant:           laneGrant,
			ref:             "refs/heads/feat/lane-2",
			promisorRevoked: true,
			wantTier:        CloneTierSafeFull,
			wantArgs:        []string{"--single-branch", "--no-tags", "--branch", "refs/heads/feat/lane-2"},
		},
		{
			name:            "revoked promisor keeps merge full",
			grant:           mergeGrant,
			ref:             MergeRefBeta,
			promisorRevoked: true,
			wantTier:        CloneTierMergeFull,
			wantArgs:        []string{"--no-tags", "--branch", MergeRefBeta},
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
			plan, denial := DecideCloneTier(tc.grant, tc.ref, tc.promisorRevoked)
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
	plan, denial := DecideCloneTier(g, MergeRefBeta, false)
	if denial != nil {
		t.Fatalf("unexpected denial: %v", denial)
	}
	for _, a := range plan.Args {
		if a == "--depth" || a == "--single-branch" || a == "--filter=blob:none" || a == "--filter=tree:0" {
			t.Fatalf("merge plan must be full, got %v", plan.Args)
		}
	}
}
