package main

import (
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/credbroker"
)

// Clone tier wiring (PLAN §0:31): a merge-bound session whose checkout is
// missing must not be repaired with a shallow partial clone; ordinary
// sessions keep the tree:0 depth-1 recipe.

func TestCheckoutCloneTierMergeGrantFull(t *testing.T) {
	grants := []credbroker.Grant{{Entry: "git", MergeRef: "refs/heads/beta"}}
	if got := checkoutCloneTier(grants, "stickland1101/bridge", "stickland1101/bridge"); got != "full" {
		t.Fatalf("merge grant tier = %q, want full", got)
	}
}

func TestCheckoutCloneTierOrdinaryPartial(t *testing.T) {
	grants := []credbroker.Grant{{Entry: "git", RefAllow: []string{"refs/heads/fix/*"}}}
	if got := checkoutCloneTier(grants, "stickland1101/bridge", "stickland1101/bridge"); got != "partial" {
		t.Fatalf("ordinary grant tier = %q, want partial", got)
	}
	if got := checkoutCloneTier(nil, "", "stickland1101/bridge"); got != "partial" {
		t.Fatalf("no grants tier = %q, want partial", got)
	}
}

func TestCheckoutCloneTierRepoMismatchPartial(t *testing.T) {
	grants := []credbroker.Grant{{Entry: "git", MergeRef: "refs/heads/beta"}}
	if got := checkoutCloneTier(grants, "stickland1101/bridge", "stickland1101/colab-lab"); got != "partial" {
		t.Fatalf("repo mismatch tier = %q, want partial", got)
	}
}

func TestCheckoutCloneScriptTierBranches(t *testing.T) {
	script := checkoutCloneScript
	if !strings.Contains(script, `tier=$4`) {
		t.Fatal("script must take tier as $4")
	}
	// Full branch: clone/fetch without shallow or filter flags.
	fullIdx := strings.Index(script, `"$tier" = "full"`)
	if fullIdx < 0 {
		t.Fatal("script must branch on tier=full")
	}
	// Partial recipe must remain for ordinary sessions.
	if !strings.Contains(script, "git clone --filter=tree:0 --depth 1 --single-branch --no-tags") {
		t.Fatal("partial clone recipe must be preserved")
	}
	// A full clone line must exist with no --depth/--filter.
	found := false
	for _, line := range strings.Split(script, "\n") {
		if strings.Contains(line, "git clone") && !strings.Contains(line, "--depth") && !strings.Contains(line, "--filter") {
			found = true
		}
		if strings.Contains(line, "git -C \"$dir\" fetch") && !strings.Contains(line, "--depth") && !strings.Contains(line, "--filter") {
			// full fetch_head branch
		}
	}
	if !found {
		t.Fatal("script must have a full git clone line without --depth/--filter")
	}
}
