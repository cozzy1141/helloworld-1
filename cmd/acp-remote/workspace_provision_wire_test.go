package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/credbroker"
)

// Wiring: maybeProvisionWorkspaces is the spawn-entry hook. Default off =
// wired but not enabled (no clone, no rows). Env on = provisions once per
// (backend, instance); a second call for the same instance is a no-op.
func TestMaybeProvisionWorkspacesWiring(t *testing.T) {
	root := t.TempDir()
	workRoot := filepath.Join(root, "work")
	upstream := filepath.Join(root, "upstream")
	for _, d := range []string{workRoot, upstream} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// See TestProvisionWorkspacesFourRepoMatrix: self-injected repo-exact
	// insteadOf overrides lease-global rewrites by design; route the local
	// upstream through the broker-prefix test hook.
	useCheckoutCloneFilePrefix(t, upstream)
	t.Setenv("BRIDGE_CRED_URL", "https://broker.smoke.test/v1/cred")
	seedBareRepo(t, upstream, "bridge")
	folders := map[string]string{
		filepath.Join(workRoot, "bridge"): "stickland1101/bridge.git",
	}
	fc := &localExecWorkspaceClient{t: t, env: []string{"HOME=" + root, "GIT_CONFIG_NOSYSTEM=1"}}
	r := &acpRunner{
		f:    &acpFlags{},
		cfg:  &acpConfig{trace: "t-provision-wire"},
		logf: t.Logf,
		credDispatch: &credDispatchIssuer{cfg: credDispatchConfig{
			FolderRepos: folders,
			Spec:        credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"},
		}},
	}
	gateRemote := filepath.Join(workRoot, "bridge")

	// Default off: wired, not enabled.
	t.Setenv("BRIDGE_WSYNC_PROVISION", "")
	if rows := r.maybeProvisionWorkspaces(context.Background(), fc, "kaggle-a", "inst-wire-1", gateRemote); rows != nil {
		t.Fatalf("env off rows=%+v want nil", rows)
	}
	if _, err := os.Stat(filepath.Join(gateRemote, ".git")); !os.IsNotExist(err) {
		t.Fatalf("env off must not clone, stat err=%v", err)
	}

	// Env on: provisions, then dedups per instance.
	t.Setenv("BRIDGE_WSYNC_PROVISION", "1")
	rows := r.maybeProvisionWorkspaces(context.Background(), fc, "kaggle-a", "inst-wire-1", gateRemote)
	if len(rows) != 1 || !rows[0].OK {
		t.Fatalf("env on rows=%+v want 1 ok", rows)
	}
	if _, err := os.Stat(filepath.Join(gateRemote, ".git")); err != nil {
		t.Fatalf("env on must clone checkout: %v", err)
	}
	if rows := r.maybeProvisionWorkspaces(context.Background(), fc, "kaggle-a", "inst-wire-1", gateRemote); rows != nil {
		t.Fatalf("second call same instance rows=%+v want nil (dedup)", rows)
	}
}
