package credgate

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/credtools"
)

func TestRefreshDirectFetchInstallsStaticPushAndDirectFetchConfig(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("requires git")
	}
	const broker = "https://broker.example/v1/cred"
	path := filepath.Join(t.TempDir(), ".gitconfig")
	if err := os.WriteFile(path, []byte("[credential]\n\thelper = !cred-git-helper\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	g, _, _ := newFakeGate(t, "installed")
	g.cfg.GitConfigPaths = []string{path}
	g.cfg.BrokerURL = broker
	g.cfg.DirectFetch = true
	g.cfg.RewriteGitConfig = rewriteGitConfigCapability
	g.cfg.RewriteGitRemote = nil
	audit, err := g.RefreshLocal(context.Background())
	if err != nil {
		t.Fatalf("refresh: %v audit=%+v", err, audit)
	}
	if !audit.DirectFetch || !audit.GitRemoteRewriteOK || audit.GitRemoteRewrite != 1 {
		t.Fatalf("audit = %+v", audit)
	}
	prefix, _ := credtools.BrokerRemotePrefix(broker)
	if v, _ := exec.Command("git", "config", "--file", path, "--get-all", "url."+prefix+".insteadOf").Output(); strings.Contains(string(v), "github.com") {
		t.Fatalf("direct mode retained fetch insteadOf: %q", v)
	}
	if v, _ := exec.Command("git", "config", "--file", path, "--get-all", "url."+prefix+".pushInsteadOf").Output(); !strings.Contains(string(v), "https://github.com/") {
		t.Fatalf("pushInsteadOf missing: %q", v)
	}
	if v, _ := exec.Command("git", "config", "--file", path, "--get", "credential.https://github.com.useHttpPath").Output(); strings.TrimSpace(string(v)) != "true" {
		t.Fatalf("useHttpPath=%q", v)
	}
	if v, _ := exec.Command("git", "config", "--file", path, "--get", "credential.https://github.com.helper").Output(); strings.TrimSpace(string(v)) != "!cred-git-helper --direct" {
		t.Fatalf("github helper=%q", v)
	}
	// Fresh git fetch URL must stay on github.com directly.
	cmd := exec.Command("git", "ls-remote", "--get-url", "https://github.com/org/repo.git")
	cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL="+path, "GIT_CONFIG_NOSYSTEM=1", "GIT_DIR="+os.DevNull)
	out, err := cmd.Output()
	if err != nil || strings.TrimSpace(string(out)) != "https://github.com/org/repo.git" {
		t.Fatalf("fetch URL = %q err=%v", out, err)
	}
}

func TestDirectFetchEnvFlagDefaultsOffAndActivates(t *testing.T) {
	off, _, _ := newFakeGate(t, "installed")
	if off.cfg.DirectFetch {
		t.Fatal("direct fetch must default off")
	}
	g := New(Config{BridgeVersion: "v", GitConfigPaths: []string{tmpGitconfig(t)}}, Deps{
		Getenv: func(k string) string {
			if k == credtools.EnvDirectFetch {
				return "on"
			}
			return ""
		},
	})
	if !g.cfg.DirectFetch {
		t.Fatal("env flag did not activate direct fetch")
	}
}
