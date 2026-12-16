package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/credbroker"
)

func initGitRepoWithOrigin(t *testing.T, dir, origin string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "init", "-q", dir).CombinedOutput(); err != nil {
		t.Fatalf("git init: %v\n%s", err, out)
	}
	if out, err := exec.Command("git", "-C", dir, "remote", "add", "origin", origin).CombinedOutput(); err != nil {
		t.Fatalf("git remote add: %v\n%s", err, out)
	}
}

func TestRepoFromRemoteURL(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
		bad  bool
	}{
		{name: "https", raw: "https://github.com/stickland1101/colab-lab.git", want: "stickland1101/colab-lab.git"},
		{name: "https without suffix", raw: "https://github.com/stickland1101/colab-lab", want: "stickland1101/colab-lab.git"},
		{name: "ssh url", raw: "ssh://git@github.com:22/stickland1101/bridge.git", want: "stickland1101/bridge.git"},
		{name: "scp", raw: "git@github.com:stickland1101/bridge.git", want: "stickland1101/bridge.git"},
		{name: "host colon", raw: "github.com:stickland1101/bridge.git", want: "stickland1101/bridge.git"},
		{name: "credential relay", raw: "https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git", want: "stickland1101/colab-lab.git"},
		{name: "bare", raw: "stickland1101/bridge.git", want: "stickland1101/bridge.git"},
		{name: "credentials not logged", raw: "https://user:secret@github.com/stickland1101/bridge.git", want: "stickland1101/bridge.git"},
		{name: "local path", raw: "/home/collin/colab-lab.git", bad: true},
		{name: "relative path", raw: "../colab-lab.git", bad: true},
		{name: "file url", raw: "file:///home/collin/colab-lab.git", bad: true},
		{name: "one segment", raw: "https://github.com/colab-lab.git", bad: true},
		{name: "wildcard", raw: "https://github.com/stickland1101/*.git", bad: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := repoFromRemoteURL(tc.raw)
			if tc.bad {
				if err == nil {
					t.Fatalf("accepted %q as %q", tc.raw, got)
				}
				if strings.Contains(err.Error(), "secret") {
					t.Fatalf("error leaked remote credentials: %v", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("repoFromRemoteURL(%q): %v", tc.raw, err)
			}
			if got != tc.want {
				t.Fatalf("repoFromRemoteURL(%q)=%q want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestSelectDispatchRepoFromFolder(t *testing.T) {
	root := t.TempDir()
	colab := filepath.Join(root, "colab-lab")
	initGitRepoWithOrigin(t, colab, "https://github.com/stickland1101/colab-lab.git")
	bridge := filepath.Join(root, "bridge")
	initGitRepoWithOrigin(t, bridge, "https://github.com/stickland1101/bridge.git")
	plain := filepath.Join(root, "plain")
	if err := os.MkdirAll(plain, 0o755); err != nil {
		t.Fatal(err)
	}

	declared := "stickland1101/bridge.git"
	repo, source, err := selectDispatchRepo(context.Background(), colab, declared, false)
	if err != nil {
		t.Fatal(err)
	}
	if repo != "stickland1101/colab-lab.git" || source != dispatchRepoSourceFolder {
		t.Fatalf("colab folder selected repo=%q source=%q", repo, source)
	}
	// A subdirectory of the worktree resolves to the same repository.
	sub := filepath.Join(colab, "harness")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	repo, source, err = selectDispatchRepo(context.Background(), sub, declared, false)
	if err != nil {
		t.Fatal(err)
	}
	if repo != "stickland1101/colab-lab.git" || source != dispatchRepoSourceFolder {
		t.Fatalf("colab subdir selected repo=%q source=%q", repo, source)
	}
	// The bridge folder stays exact; a wildcard declaration never leaks into
	// the folder binding.
	repo, source, err = selectDispatchRepo(context.Background(), bridge, "stickland1101/*.git", false)
	if err != nil {
		t.Fatal(err)
	}
	if repo != "stickland1101/bridge.git" || source != dispatchRepoSourceFolder {
		t.Fatalf("bridge folder selected repo=%q source=%q", repo, source)
	}
	if strings.Contains(repo, "*") {
		t.Fatalf("folder binding was widened to a wildcard: %q", repo)
	}
	// A non-git folder keeps the declaration fallback (legacy behavior).
	repo, source, err = selectDispatchRepo(context.Background(), plain, declared, false)
	if err != nil {
		t.Fatal(err)
	}
	if repo != declared || source != dispatchRepoSourceDeclaration {
		t.Fatalf("plain folder selected repo=%q source=%q", repo, source)
	}
	// An explicit operator pin wins over the folder.
	repo, source, err = selectDispatchRepo(context.Background(), colab, declared, true)
	if err != nil {
		t.Fatal(err)
	}
	if repo != declared || source != dispatchRepoSourceDeclaration {
		t.Fatalf("pinned repo=%q source=%q", repo, source)
	}
}

func TestSelectDispatchRepoOwnerGuard(t *testing.T) {
	root := t.TempDir()
	fork := filepath.Join(root, "colab-lab")
	initGitRepoWithOrigin(t, fork, "https://github.com/someone-else/colab-lab.git")
	_, _, err := selectDispatchRepo(context.Background(), fork, "stickland1101/bridge.git", false)
	if err == nil || !strings.Contains(err.Error(), "owner") {
		t.Fatalf("different-owner folder accepted: %v", err)
	}
}

func writeLeaseTokenMap(t *testing.T, body string, mode os.FileMode) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "lease-tokens.json")
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestParseLeaseTokenMapFile(t *testing.T) {
	good := `{"version":1,"tokens":{
		"stickland1101/Bridge": "/tmp/lane-capbinding0900/bridge.token",
		"stickland1101/colab-lab.git": "/tmp/lane-capbinding0900/colab.token"
	}}`
	path := writeLeaseTokenMap(t, good, 0o600)
	got, err := parseLeaseTokenMapFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if got["stickland1101/bridge.git"] != "/tmp/lane-capbinding0900/bridge.token" {
		t.Fatalf("bridge binding not normalized: %+v", got)
	}
	if got["stickland1101/colab-lab.git"] != "/tmp/lane-capbinding0900/colab.token" {
		t.Fatalf("colab binding missing: %+v", got)
	}

	bad := []struct {
		name string
		body string
		mode os.FileMode
	}{
		{"loose mode", `{"tokens":{"owner/repo.git":"/tmp/a.token"}}`, 0o644},
		{"relative token", `{"tokens":{"owner/repo.git":"a.token"}}`, 0o600},
		{"wildcard repo", `{"tokens":{"owner/*.git":"/tmp/a.token"}}`, 0o600},
		{"empty tokens", `{"tokens":{}}`, 0o600},
		{"unknown field", `{"tokens":{"owner/repo.git":"/tmp/a.token"},"extra":true}`, 0o600},
		{"trailing json", `{"tokens":{"owner/repo.git":"/tmp/a.token"}} {}`, 0o600},
		{"duplicate canonical", `{"tokens":{"Owner/Repo":"/tmp/a.token","owner/repo.git":"/tmp/b.token"}}`, 0o600},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			p := writeLeaseTokenMap(t, tc.body, tc.mode)
			if _, err := parseLeaseTokenMapFile(p); err == nil {
				t.Fatalf("accepted invalid map: %s", tc.body)
			}
		})
	}

	target := writeLeaseTokenMap(t, good, 0o600)
	link := filepath.Join(t.TempDir(), "link.json")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, err := parseLeaseTokenMapFile(link); err == nil {
		t.Fatal("symlinked token map accepted")
	}
}

func TestLeaseTokenFileForRepo(t *testing.T) {
	mapped := credDispatchConfig{
		Spec:           credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"},
		LeaseTokenFile: "/fallback.token",
		LeaseTokenFiles: map[string]string{
			"stickland1101/bridge.git":    "/bridge.token",
			"stickland1101/colab-lab.git": "/colab.token",
		},
	}
	cases := []struct {
		name    string
		cfg     credDispatchConfig
		repo    string
		source  string
		want    string
		wantErr bool
	}{
		{"mapped colab", mapped, "stickland1101/colab-lab.git", dispatchRepoSourceFolder, "/colab.token", false},
		{"mapped bridge", mapped, "stickland1101/bridge.git", dispatchRepoSourceFolder, "/bridge.token", false},
		{"mapped case suffix", mapped, "Stickland1101/Colab-Lab", dispatchRepoSourceFolder, "/colab.token", false},
		{"mapped missing folder", mapped, "stickland1101/one-agent.git", dispatchRepoSourceFolder, "", true},
		{"mapped declaration missing", mapped, "stickland1101/one-agent.git", dispatchRepoSourceDeclaration, "/fallback.token", false},
		{"single fallback bridge folder", credDispatchConfig{
			Spec: credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"}, LeaseTokenFile: "/fallback.token",
		}, "stickland1101/bridge.git", dispatchRepoSourceFolder, "/fallback.token", false},
		{"single fallback colab folder", credDispatchConfig{
			Spec: credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"}, LeaseTokenFile: "/fallback.token",
		}, "stickland1101/colab-lab.git", dispatchRepoSourceFolder, "", true},
		{"wildcard declaration covers fallback", credDispatchConfig{
			Spec: credbroker.DispatchSpec{Repo: "stickland1101/*.git"}, LeaseTokenFile: "/fallback.token",
		}, "stickland1101/colab-lab.git", dispatchRepoSourceFolder, "/fallback.token", false},
		{"no token", credDispatchConfig{
			Spec: credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"},
		}, "stickland1101/bridge.git", dispatchRepoSourceDeclaration, "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := tc.cfg.leaseTokenFileForRepo(tc.repo, tc.source)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("accepted repo=%q source=%q -> %q", tc.repo, tc.source, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("leaseTokenFileForRepo: %v", err)
			}
			if got != tc.want {
				t.Fatalf("token=%q want %q", got, tc.want)
			}
		})
	}
}

// TestIssueDispatchFolderSelectsExactRepo is the regression for the colab lane:
// the runner folder is colab-lab, the declaration is exact to bridge, and the
// token map points colab-lab at its own exact parent lease. The derived child
// must be bound to colab-lab, not bridge, and must not use a wildcard.
func TestIssueDispatchFolderSelectsExactRepo(t *testing.T) {
	_, sock, lc := stage7Broker(t)
	parentSpec := stage7LeaseSpec()
	parentSpec.Repo = "owner/colab-lab.git"
	parent, err := lc.Bootstrap(context.Background(), parentSpec)
	if err != nil {
		t.Fatal(err)
	}
	parentToken := writeLeaseTokenFile(t, parent.Token)

	root := t.TempDir()
	folder := filepath.Join(root, "colab-lab")
	initGitRepoWithOrigin(t, folder, "https://github.com/owner/colab-lab.git")

	cfg := credDispatchConfig{
		AdminSocket: sock, BrokerURL: "https://cred.example/v1",
		Spec:            credbroker.DispatchSpec{Repo: "owner/bridge.git"},
		Mode:            credDispatchModeLease,
		LeaseTokenFiles: map[string]string{"owner/colab-lab.git": parentToken},
	}
	r := stage7Runner(cfg, "tr-7", "lane-b")
	r.cfg.localCwd = folder

	_, h, err := r.issueDispatchCredentialHandle(context.Background(), stage7Target("lease-7"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if h == nil {
		t.Fatal("no capability issued")
	}
	if h.Repo != "owner/colab-lab.git" {
		t.Fatalf("dispatch bound to %q, want owner/colab-lab.git", h.Repo)
	}
	if strings.Contains(h.Repo, "*") {
		t.Fatalf("dispatch repo was widened: %q", h.Repo)
	}
	if h.Shared {
		t.Fatal("other-lane dispatch unexpectedly shared the parent token")
	}
	if h.Lease != "lease-7" || h.Lane != "lane-b" {
		t.Fatalf("child binding wrong: %+v", h)
	}
}
