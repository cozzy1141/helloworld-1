package branchcleanup

import "testing"

// wip/* holds session checkpoint early-pushes (unmerged work in flight);
// ordinary post-merge cleanup must never delete it. Expiry is the separate
// retention path (wip_retention.go), not Cleanup.
func TestWipBranchesKeptByCleanup(t *testing.T) {
	for _, branch := range []string{"wip/lane-ckpt-1", "wip/tr-1"} {
		if !IsProtectedBranch(branch, nil) {
			t.Errorf("IsProtectedBranch(%q) = false, want keep", branch)
		}
	}
}
