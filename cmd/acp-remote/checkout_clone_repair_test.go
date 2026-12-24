package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/pathrewrite"
	"github.com/stickland1101/bridge/internal/sched"
)

// localExecWorkspaceClient executes the real checkout scripts on this host.
// It is a smoke harness, not a unit fake: the probe/origin/clone shell code is
// the production constant and git is the real binary.
type localExecWorkspaceClient struct {
	t      *testing.T
	env    []string
	mu     sync.Mutex
	calls  []string
	output []string
}

func (c *localExecWorkspaceClient) Stat(context.Context, string) (client.StatResp, error) {
	return client.StatResp{}, nil
}

func (c *localExecWorkspaceClient) GetFile(context.Context, string) ([]byte, error) {
	return nil, fmt.Errorf("%w: not used", client.ErrNotFound)
}

func (c *localExecWorkspaceClient) PutFile(context.Context, string, string, []byte, int64) error {
	return nil
}

func (c *localExecWorkspaceClient) PushDirStream(context.Context, string, string, int64) (int64, error) {
	return 0, nil
}

func (c *localExecWorkspaceClient) Exec(ctx context.Context, req client.ExecReq, onEvent func(client.Event)) (int, error) {
	if len(req.Argv) < 3 {
		return 2, fmt.Errorf("argv too short: %v", req.Argv)
	}
	cmd := exec.CommandContext(ctx, req.Argv[0], req.Argv[1:]...)
	cmd.Dir = "/tmp"
	cmd.Env = append(os.Environ(), c.env...)
	for k, v := range req.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	code := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		} else {
			return 1, err
		}
	}
	c.mu.Lock()
	c.calls = append(c.calls, req.Argv[2])
	c.output = append(c.output, stdout.String())
	c.mu.Unlock()
	if onEvent != nil && stdout.Len() > 0 {
		onEvent(client.Event{T: "out", D: base64.StdEncoding.EncodeToString(stdout.Bytes())})
	}
	if stderr.Len() > 0 {
		c.t.Logf("exec stderr: %s", strings.TrimSpace(stderr.String()))
	}
	return code, nil
}

// seedBareRepo creates a local upstream with one commit on main and enables
// partial-clone filters so --filter=tree:0 is actually exercised.
func seedBareRepo(t *testing.T, root, name string) string {
	t.Helper()
	bare := filepath.Join(root, "stickland1101", name+".git")
	if err := os.MkdirAll(filepath.Dir(bare), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "init", "-q", "--bare", "-b", "main", bare).CombinedOutput(); err != nil {
		t.Fatalf("init bare %s: %v: %s", name, err, out)
	}
	seed := filepath.Join(root, name+"-seed")
	if out, err := exec.Command("git", "init", "-q", "-b", "main", seed).CombinedOutput(); err != nil {
		t.Fatalf("init seed %s: %v: %s", name, err, out)
	}
	if err := os.WriteFile(filepath.Join(seed, "README.md"), []byte("# "+name+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"-C", seed, "add", "."},
		{"-C", seed, "-c", "user.email=smoke@example.test", "-c", "user.name=smoke", "commit", "-qm", "init"},
		{"-C", seed, "remote", "add", "origin", bare},
		{"-C", seed, "push", "-q", "origin", "main"},
		{"-C", bare, "config", "uploadpack.allowFilter", "true"},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	return bare
}

// TestCheckoutGatePartialCloneRepairsMissingFourRepos is the fail-first
// reproduction: on a new lease /work has no bridge/colab-lab/one-agent/newapi
// checkout, the session cwd is the remote spelling, and the old repair path
// skips (remote-spelled-non-authoritative) then quarantines. The fixed path
// must partial-clone each repo on the lease, leave a valid .git+HEAD and a
// dual-URL origin (github fetch + broker pushurl).
func TestCheckoutGatePartialCloneRepairsMissingFourRepos(t *testing.T) {
	root := t.TempDir()
	workRoot := filepath.Join(root, "work")
	upstream := filepath.Join(root, "upstream")
	localRoot := filepath.Join(root, "control")
	for _, d := range []string{workRoot, upstream, localRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// The production origin is https://github.com/<owner>/<repo>.git; rewrite
	// it to the local upstream so the smoke needs no network capability.
	gitConfig := filepath.Join(root, "gitconfig")
	var cfg strings.Builder
	cfg.WriteString("[url \"file://" + upstream + "/\"]\n\tinsteadOf = https://github.com/\n")
	if err := os.WriteFile(gitConfig, []byte(cfg.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_CRED_URL", "https://broker.smoke.test/v1/cred")

	names := []string{"bridge", "colab-lab", "one-agent", "newapi"}
	folders := map[string]string{}
	for _, name := range names {
		seedBareRepo(t, upstream, name)
		if err := os.MkdirAll(filepath.Join(localRoot, name), 0o755); err != nil {
			t.Fatal(err)
		}
		folders[filepath.Join(workRoot, name)] = "stickland1101/" + name + ".git"
	}

	fc := &localExecWorkspaceClient{t: t, env: []string{"GIT_CONFIG_GLOBAL=" + gitConfig}}
	st := checkoutGateState(t)
	r := checkoutGateRunner(t, filepath.Join(localRoot, "unused"), workRoot, st)
	r.cfg.rev = pathrewrite.New(map[string]string{localRoot: workRoot}, true)
	r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		FolderRepos: folders,
		Spec:        credbroker.DispatchSpec{Repo: "stickland1101/bridge.git"},
	}}

	for _, name := range names {
		remote := filepath.Join(workRoot, name)
		r.noteSessionCwd(remote)
		if err := r.ensureCheckoutReadyFor(context.Background(), fc, "colab-a", "inst-1", remote); err != nil {
			t.Fatalf("%s: missing checkout must be repaired by partial clone, got %v", name, err)
		}
		if _, err := os.Stat(filepath.Join(remote, ".git")); err != nil {
			t.Fatalf("%s: .git missing after repair: %v", name, err)
		}
		if out, err := exec.Command("git", "-C", remote, "rev-parse", "--verify", "HEAD").Output(); err != nil || strings.TrimSpace(string(out)) == "" {
			t.Fatalf("%s: HEAD invalid after repair: %v %s", name, err, out)
		}
		origin, _ := exec.Command("git", "-C", remote, "config", "--get", "remote.origin.url").Output()
		wantOrigin := "https://github.com/stickland1101/" + name + ".git"
		if got := strings.TrimSpace(string(origin)); got != wantOrigin {
			t.Fatalf("%s: origin = %q, want %q", name, got, wantOrigin)
		}
		push, _ := exec.Command("git", "-C", remote, "config", "--get", "remote.origin.pushurl").Output()
		wantPush := "https://broker.smoke.test/v1/cred/v1/git/git/github/stickland1101/" + name + ".git"
		if got := strings.TrimSpace(string(push)); got != wantPush {
			t.Fatalf("%s: pushurl = %q, want %q", name, got, wantPush)
		}
		filter, _ := exec.Command("git", "-C", remote, "config", "--get", "remote.origin.partialclonefilter").Output()
		if got := strings.TrimSpace(string(filter)); got != "tree:0" {
			t.Fatalf("%s: partialclonefilter = %q, want tree:0", name, got)
		}
	}
	st.Reload()
	if h := st.Health["colab-a"]; h.CheckoutQuarantined {
		t.Fatalf("repaired checkouts must not stay quarantined: %+v", h)
	}
}

// PASS_TO_PASS guard: an already-ready checkout is never cloned or pushed.
func TestCheckoutGateReadyLeaseSkipsCloneRepair(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "work", "bridge")
	upstream := seedBareRepo(t, root, "bridge")
	if out, err := exec.Command("git", "init", "-q", "-b", "main", dir).CombinedOutput(); err != nil {
		t.Fatalf("init: %v: %s", err, out)
	}
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"-C", dir, "add", "."},
		{"-C", dir, "-c", "user.email=smoke@example.test", "-c", "user.name=smoke", "commit", "-qm", "init"},
		{"-C", dir, "remote", "add", "origin", upstream},
	} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
	}
	fc := &localExecWorkspaceClient{t: t}
	st := checkoutGateState(t)
	r := checkoutGateRunner(t, dir, dir, st)
	r.cfg.rev = pathrewrite.New(map[string]string{dir: dir}, true)
	r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		FolderRepos: map[string]string{dir: "stickland1101/bridge.git"},
	}}
	r.noteSessionCwd(dir)
	// The origin is intentionally unreachable here; what matters is that a
	// ready checkout (valid .git/HEAD) is not repaired by cloning over it.
	if err := r.ensureCheckoutReadyFor(context.Background(), fc, "colab-a", "inst-1", dir); err != nil {
		t.Fatalf("ready checkout should be allowed/UNKNOWN, got %v", err)
	}
	for _, call := range fc.calls {
		if strings.Contains(call, "wsync-clone") {
			t.Fatalf("ready checkout must not run clone repair")
		}
	}
	_ = sched.CheckoutProbe{}
}

// An existing .git with an unborn/invalid HEAD is repaired in place: fetch the
// remote HEAD, detach it, normalize the dual-URL origin, and never delete
// untracked worktree files.
func TestCheckoutGateExistingGitInvalidHeadFetchAndKeepWorktree(t *testing.T) {
	root := t.TempDir()
	workRoot := filepath.Join(root, "work")
	upstream := filepath.Join(root, "upstream")
	localRoot := filepath.Join(root, "control")
	for _, d := range []string{workRoot, upstream, localRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	gitConfig := filepath.Join(root, "gitconfig")
	if err := os.WriteFile(gitConfig,
		[]byte("[url \"file://"+upstream+"/\"]\n\tinsteadOf = https://github.com/\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_CRED_URL", "https://broker.smoke.test/v1/cred")
	seedBareRepo(t, upstream, "bridge")

	dir := filepath.Join(workRoot, "bridge")
	if out, err := exec.Command("git", "init", "-q", "-b", "main", dir).CombinedOutput(); err != nil {
		t.Fatalf("init: %v: %s", err, out)
	}
	keep := filepath.Join(dir, "local-note.txt")
	if err := os.WriteFile(keep, []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("git", "-C", dir, "remote", "add", "origin",
		"https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git").CombinedOutput(); err != nil {
		t.Fatalf("remote add: %v: %s", err, out)
	}

	fc := &localExecWorkspaceClient{t: t, env: []string{"GIT_CONFIG_GLOBAL=" + gitConfig}}
	st := checkoutGateState(t)
	r := checkoutGateRunner(t, filepath.Join(localRoot, "unused"), workRoot, st)
	r.cfg.rev = pathrewrite.New(map[string]string{localRoot: workRoot}, true)
	r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		FolderRepos: map[string]string{dir: "stickland1101/bridge.git"},
	}}
	r.noteSessionCwd(dir)
	if err := r.ensureCheckoutReadyFor(context.Background(), fc, "colab-a", "inst-1", dir); err != nil {
		t.Fatalf("invalid HEAD checkout must be repaired in place, got %v", err)
	}
	if out, err := exec.Command("git", "-C", dir, "rev-parse", "--verify", "HEAD").Output(); err != nil || strings.TrimSpace(string(out)) == "" {
		t.Fatalf("HEAD invalid after repair: %v %s", err, out)
	}
	if got, _ := exec.Command("git", "-C", dir, "config", "--get", "remote.origin.url").Output(); strings.TrimSpace(string(got)) != "https://github.com/stickland1101/bridge.git" {
		t.Fatalf("origin = %q", got)
	}
	if got, _ := exec.Command("git", "-C", dir, "config", "--get", "remote.origin.pushurl").Output(); strings.TrimSpace(string(got)) != "https://broker.smoke.test/v1/cred/v1/git/git/github/stickland1101/bridge.git" {
		t.Fatalf("pushurl = %q", got)
	}
	if b, err := os.ReadFile(keep); err != nil || string(b) != "keep\n" {
		t.Fatalf("existing worktree file must be preserved: %q %v", b, err)
	}
}

// A non-empty non-git directory is never overwritten by clone repair; the
// gate keeps the existing quarantine/switch behavior and the files survive.
func TestCheckoutCloneRepairRefusesNonEmptyNonGitDir(t *testing.T) {
	root := t.TempDir()
	workRoot := filepath.Join(root, "work")
	localRoot := filepath.Join(root, "control")
	dir := filepath.Join(workRoot, "bridge")
	for _, d := range []string{dir, localRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	keep := filepath.Join(dir, "keep.txt")
	if err := os.WriteFile(keep, []byte("do not overwrite\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_CRED_URL", "https://broker.smoke.test/v1/cred")
	fc := &localExecWorkspaceClient{t: t}
	st := checkoutGateState(t)
	r := checkoutGateRunner(t, filepath.Join(localRoot, "unused"), workRoot, st)
	r.cfg.rev = pathrewrite.New(map[string]string{localRoot: workRoot}, true)
	r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		FolderRepos: map[string]string{dir: "stickland1101/bridge.git"},
	}}
	r.noteSessionCwd(dir)
	if err := r.ensureCheckoutReadyFor(context.Background(), fc, "colab-a", "inst-1", dir); !errors.Is(err, errCheckoutQuarantined) {
		t.Fatalf("non-empty non-git dir must stay quarantined, got %v", err)
	}
	if b, err := os.ReadFile(keep); err != nil || string(b) != "do not overwrite\n" {
		t.Fatalf("existing directory content must be preserved: %q %v", b, err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
		t.Fatalf("clone repair must not create .git inside a non-empty non-git dir")
	}
}

// Existing .git with NO origin remote at all (seed/init residue on a fresh
// lease): probe reports 缺 remote.origin, repair must add origin (set-url
// fails when the remote does not exist), fetch HEAD and keep worktree files.
func TestCheckoutGateExistingGitNoOriginRemoteRepair(t *testing.T) {
	root := t.TempDir()
	workRoot := filepath.Join(root, "work")
	upstream := filepath.Join(root, "upstream")
	localRoot := filepath.Join(root, "control")
	for _, d := range []string{workRoot, upstream, localRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	gitConfig := filepath.Join(root, "gitconfig")
	if err := os.WriteFile(gitConfig,
		[]byte("[url \"file://"+upstream+"/\"]\n\tinsteadOf = https://github.com/\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_CRED_URL", "https://broker.smoke.test/v1/cred")
	seedBareRepo(t, upstream, "bridge")
	dir := filepath.Join(workRoot, "bridge")
	if out, err := exec.Command("git", "init", "-q", "-b", "main", dir).CombinedOutput(); err != nil {
		t.Fatalf("init: %v: %s", err, out)
	}
	keep := filepath.Join(dir, "local-note.txt")
	if err := os.WriteFile(keep, []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	fc := &localExecWorkspaceClient{t: t, env: []string{"GIT_CONFIG_GLOBAL=" + gitConfig}}
	st := checkoutGateState(t)
	r := checkoutGateRunner(t, filepath.Join(localRoot, "unused"), workRoot, st)
	r.cfg.rev = pathrewrite.New(map[string]string{localRoot: workRoot}, true)
	r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		FolderRepos: map[string]string{dir: "stickland1101/bridge.git"},
	}}
	r.noteSessionCwd(dir)
	if err := r.ensureCheckoutReadyFor(context.Background(), fc, "colab-a", "inst-1", dir); err != nil {
		t.Fatalf("no-origin checkout must be repaired in place, got %v", err)
	}
	if out, err := exec.Command("git", "-C", dir, "rev-parse", "--verify", "HEAD").Output(); err != nil || strings.TrimSpace(string(out)) == "" {
		t.Fatalf("HEAD invalid after repair: %v %s", err, out)
	}
	if got, _ := exec.Command("git", "-C", dir, "config", "--get", "remote.origin.url").Output(); strings.TrimSpace(string(got)) != "https://github.com/stickland1101/bridge.git" {
		t.Fatalf("origin = %q", got)
	}
	if got, _ := exec.Command("git", "-C", dir, "config", "--get", "remote.origin.pushurl").Output(); strings.TrimSpace(string(got)) != "https://broker.smoke.test/v1/cred/v1/git/git/github/stickland1101/bridge.git" {
		t.Fatalf("pushurl = %q", got)
	}
	if b, err := os.ReadFile(keep); err != nil || string(b) != "keep\n" {
		t.Fatalf("existing worktree file must be preserved: %q %v", b, err)
	}
}
