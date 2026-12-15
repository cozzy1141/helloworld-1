package credgate

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// CRED-HELPER-CBT-2248: spawn gate / refresh-lane must install the
// GitHub -> broker remote rewrite alongside credential.helper.

func tmpGitconfig(t *testing.T) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "gitconfig")
	if err := os.WriteFile(p, []byte("[credential]\n\thelper = store\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestRefreshInstallsBrokerRemoteRewrite(t *testing.T) {
	gate, _, _ := newFakeGate(t, "installed")
	gitconfig := tmpGitconfig(t)
	var remotePaths []string
	gate.cfg.GitConfigPaths = []string{gitconfig}
	gate.cfg.BrokerURL = "https://broker.example/v1/cred"
	gate.cfg.RewriteGitRemote = func(p string) error { remotePaths = append(remotePaths, p); return nil }
	audit, err := gate.RefreshLocal(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(remotePaths) != 1 || audit.GitRemoteRewrite != 1 || !audit.GitRemoteRewriteOK {
		t.Fatalf("paths=%v audit=%+v", remotePaths, audit)
	}
}

func TestRefreshSkipsRemoteRewriteWithoutBrokerURL(t *testing.T) {
	gate, _, _ := newFakeGate(t, "installed")
	gate.cfg.GitConfigPaths = []string{tmpGitconfig(t)}
	gate.cfg.BrokerURL = ""
	calls := 0
	gate.cfg.RewriteGitRemote = func(string) error { calls++; return nil }
	audit, err := gate.RefreshLocal(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if calls != 0 || audit.GitRemoteRewrite != 0 {
		t.Fatalf("calls=%d rewrite=%d want skip", calls, audit.GitRemoteRewrite)
	}
}

func TestRefreshRemoteRewriteFromSpawnEnvHint(t *testing.T) {
	gate, _, _ := newFakeGate(t, "installed")
	gate.cfg.GitConfigPaths = []string{tmpGitconfig(t)}
	gate.cfg.BrokerURL = ""
	var remotePaths []string
	gate.cfg.RewriteGitRemote = func(p string) error { remotePaths = append(remotePaths, p); return nil }
	_, audit, err := gate.PrepareSpawn(context.Background(), SpawnRequest{
		Kind: "exec", Lane: "lane-remote-hint", ExtraEnv: fakeCredMap(),
	})
	if err != nil {
		t.Fatalf("PrepareSpawn: %v audit=%+v", err, audit)
	}
	if len(remotePaths) != 1 {
		t.Fatalf("spawn creds URL hint must drive rewrite: %v audit=%+v", remotePaths, audit)
	}
}
