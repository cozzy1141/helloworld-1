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

// Matrix: bridge bad remote (must not block others), colab-lab+one-agent
// missing, newapi existing .git without origin. Expect 4 structured rows,
// 3 ok, dual-URL + HEAD on the repaired three.
func TestProvisionWorkspacesFourRepoMatrix(t *testing.T) {
	root := t.TempDir()
	workRoot := filepath.Join(root, "work")
	upstream := filepath.Join(root, "upstream")
	for _, d := range []string{workRoot, upstream} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// Clone repair self-injects a repo-exact insteadOf (C9) that deliberately
	// overrides any lease-global rewrite, so a GIT_CONFIG_GLOBAL file://
	// upstream cannot route these clones. Translate the broker prefix to the
	// local file:// upstream through the established test hook instead.
	useCheckoutCloneFilePrefix(t, upstream)
	t.Setenv("BRIDGE_CRED_URL", "https://broker.smoke.test/v1/cred")

	names := []string{"bridge", "colab-lab", "newapi", "one-agent"}
	folders := map[string]string{}
	for _, name := range names {
		if name != "bridge" { // bridge upstream deliberately absent = bad remote
			seedBareRepo(t, upstream, name)
		}
		folders[filepath.Join(workRoot, name)] = "stickland1101/" + name + ".git"
		// duplicate non-/work spelling must not double-provision
		folders[filepath.Join(root, "home", name)] = "stickland1101/" + name + ".git"
	}
	// newapi: existing .git, one commit, no origin remote
	newapiDir := filepath.Join(workRoot, "newapi")
	if err := os.MkdirAll(newapiDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"init", "-q", "-b", "main", newapiDir},
		{"-C", newapiDir, "-c", "user.email=s@e.test", "-c", "user.name=s", "commit", "-q", "--allow-empty", "-m", "init"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}

	fc := &localExecWorkspaceClient{t: t, env: []string{"HOME=" + root, "GIT_CONFIG_NOSYSTEM=1"}}
	r := &acpRunner{
		f:    &acpFlags{},
		cfg:  &acpConfig{trace: "t-provision"},
		logf: t.Logf,
		credDispatch: &credDispatchIssuer{cfg: credDispatchConfig{
			FolderRepos: folders,
			Spec:        credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"},
		}},
	}
	rows := r.provisionWorkspaces(context.Background(), fc, workRoot)
	if len(rows) != 4 {
		t.Fatalf("rows=%d want 4: %+v", len(rows), rows)
	}
	ok := 0
	for _, row := range rows {
		line := row.String()
		if !strings.HasPrefix(line, "WSYNC-PROVISION ") || !strings.Contains(line, "path=") || !strings.Contains(line, "repo=") || !strings.Contains(line, "ok=") {
			t.Fatalf("unstructured row: %q", line)
		}
		if row.OK {
			ok++
		}
	}
	if ok != 3 {
		t.Fatalf("ok=%d want 3 rows=%+v", ok, rows)
	}
	if rows[0].OK {
		t.Fatalf("bridge bad remote must fail its row: %+v", rows[0])
	}
	for _, name := range []string{"colab-lab", "newapi", "one-agent"} {
		dir := filepath.Join(workRoot, name)
		if out, err := exec.Command("git", "-C", dir, "rev-parse", "--verify", "HEAD").Output(); err != nil || strings.TrimSpace(string(out)) == "" {
			t.Fatalf("%s HEAD invalid: %v %s", name, err, out)
		}
		origin, _ := exec.Command("git", "-C", dir, "config", "--get", "remote.origin.url").Output()
		if got, want := strings.TrimSpace(string(origin)), "https://github.com/stickland1101/"+name+".git"; got != want {
			t.Fatalf("%s origin=%q want %q", name, got, want)
		}
		push, _ := exec.Command("git", "-C", dir, "config", "--get", "remote.origin.pushurl").Output()
		if got := strings.TrimSpace(string(push)); !strings.Contains(got, "broker.smoke.test") || !strings.HasSuffix(got, name+".git") {
			t.Fatalf("%s pushurl=%q want broker dual-url", name, got)
		}
	}
}
