package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/trunk"
)

// --- real-git fixture for the composite-gate land wiring -------------------

func runTrunkLandGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=trunk-land", "GIT_AUTHOR_EMAIL=trunk-land@example.invalid",
		"GIT_COMMITTER_NAME=trunk-land", "GIT_COMMITTER_EMAIL=trunk-land@example.invalid",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

func writeTrunkLandFile(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// newTrunkLandFixture builds a real work repo (main + chg-a) and a real bare
// push target. Nothing here touches a network remote.
func newTrunkLandFixture(t *testing.T) (repo, remote string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	root := t.TempDir()
	repo = filepath.Join(root, "work")
	remote = filepath.Join(root, "remote.git")
	if err := os.MkdirAll(repo, 0o700); err != nil {
		t.Fatal(err)
	}
	runTrunkLandGit(t, root, "init", "--bare", "-q", remote)
	runTrunkLandGit(t, repo, "init", "-q", "-b", "main")
	runTrunkLandGit(t, repo, "config", "user.name", "trunk-land")
	runTrunkLandGit(t, repo, "config", "user.email", "trunk-land@example.invalid")
	writeTrunkLandFile(t, repo, "base.txt", "base\n")
	runTrunkLandGit(t, repo, "add", "base.txt")
	runTrunkLandGit(t, repo, "commit", "-q", "-m", "base")
	runTrunkLandGit(t, repo, "remote", "add", "origin", remote)
	runTrunkLandGit(t, repo, "push", "-q", "origin", "main")
	runTrunkLandGit(t, repo, "checkout", "-q", "-b", "chg-a")
	writeTrunkLandFile(t, repo, "a.txt", "change a\n")
	runTrunkLandGit(t, repo, "add", "a.txt")
	runTrunkLandGit(t, repo, "commit", "-q", "-m", "change a")
	return repo, remote
}

func trunkLandCandidate(t *testing.T, repo string) trunk.Candidate {
	t.Helper()
	cand, err := trunk.BuildCandidate(context.Background(), trunk.ExecGit{}, trunk.CandidateOptions{
		RepoDir:  repo,
		MainRef:  "refs/heads/main",
		Changes:  []trunk.Change{{ChangeID: "a", Branch: "chg-a"}},
		TempRoot: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("BuildCandidate: %v", err)
	}
	t.Cleanup(cand.Cleanup)
	return cand
}

func trunkLandRequest(cand trunk.Candidate, env map[string]string) trunk.LandRequest {
	return trunk.LandRequest{
		Repo: "stickland1101/bridge", TrainID: "train-land-wiring",
		Candidate:        cand,
		TestedTreeHash:   cand.TreeHash,
		Verdict:          trunk.VerdictGreen,
		LiveMainHead:     cand.ParentSHA,
		ExpectedMainHead: cand.ParentSHA,
		Whitelist:        map[string]string{"stickland1101/bridge": "git/github"},
		Env:              env,
	}
}

func remoteMain(t *testing.T, remote string) string {
	t.Helper()
	out := strings.TrimSpace(runTrunkLandGit(t, remote, "rev-parse", "refs/heads/main"))
	return strings.Fields(out)[0]
}

// TestTrunkLandUnwiredRealCallFails is the fail-first fixture: with both
// operator switches on, a real call without a wired push capability must fail
// closed instead of silently reporting success.
func TestTrunkLandUnwiredRealCallFails(t *testing.T) {
	repo, _ := newTrunkLandFixture(t)
	cand := trunkLandCandidate(t, repo)
	push := trunkLandPush(trunk.ExecGit{}, repo, "origin", "stickland1101/bridge", false)
	if push != nil {
		t.Fatalf("push capability must be nil when the wiring flag is off")
	}
	res, err := trunk.DecideLand(context.Background(), trunkLandRequest(cand, map[string]string{
		trunk.EnvTrunkLandEnabled: "1", trunk.EnvTrunkLandReal: "1",
	}), push)
	if err != nil {
		t.Fatalf("DecideLand: %v", err)
	}
	if res.OK || res.Pushed || res.Code != trunk.CodePushFailed {
		t.Fatalf("unwired real call=%+v want fail-closed %s", res, trunk.CodePushFailed)
	}
}

// TestTrunkLandWiredRealFastForwardsMain proves the wired escape hatch really
// pushes the exact candidate commit to refs/heads/main on a real bare remote.
func TestTrunkLandWiredRealFastForwardsMain(t *testing.T) {
	repo, remote := newTrunkLandFixture(t)
	cand := trunkLandCandidate(t, repo)
	before := remoteMain(t, remote)
	if before != cand.ParentSHA {
		t.Fatalf("remote main=%s want candidate parent=%s", before, cand.ParentSHA)
	}
	push := trunkLandPush(trunk.ExecGit{}, repo, "origin", "stickland1101/bridge", true)
	if push == nil {
		t.Fatal("push capability must be non-nil when the wiring flag is on")
	}
	res, err := trunk.DecideLand(context.Background(), trunkLandRequest(cand, map[string]string{
		trunk.EnvTrunkLandEnabled: "1", trunk.EnvTrunkLandReal: "1",
	}), push)
	if err != nil || !res.OK || !res.Pushed || res.Mode != "real" {
		t.Fatalf("wired real call=%+v err=%v want pushed", res, err)
	}
	if got := remoteMain(t, remote); got != cand.HeadSHA {
		t.Fatalf("remote main=%s want candidate head=%s", got, cand.HeadSHA)
	}
}

// TestTrunkLandKillSwitchesAndEscapeHatch covers the default-off flag, the env
// kill switch, the shadow-only switch, and the no-push escape hatch.
func TestTrunkLandKillSwitchesAndEscapeHatch(t *testing.T) {
	repo, remote := newTrunkLandFixture(t)
	cand := trunkLandCandidate(t, repo)
	before := remoteMain(t, remote)

	t.Run("enabled switch off denies closed", func(t *testing.T) {
		res, err := trunk.DecideLand(context.Background(), trunkLandRequest(cand, map[string]string{}),
			trunkLandPush(trunk.ExecGit{}, repo, "origin", "stickland1101/bridge", true))
		if err != nil || res.Code != trunk.CodeLandDisabled || res.Pushed {
			t.Fatalf("disabled=%+v err=%v", res, err)
		}
	})
	t.Run("real switch off stays shadow", func(t *testing.T) {
		res, err := trunk.DecideLand(context.Background(), trunkLandRequest(cand, map[string]string{
			trunk.EnvTrunkLandEnabled: "1",
		}), trunkLandPush(trunk.ExecGit{}, repo, "origin", "stickland1101/bridge", true))
		if err != nil || !res.OK || res.Mode != "shadow" || res.Pushed {
			t.Fatalf("shadow=%+v err=%v", res, err)
		}
	})
	t.Run("push flag off keeps shadow", func(t *testing.T) {
		res, err := trunk.DecideLand(context.Background(), trunkLandRequest(cand, map[string]string{
			trunk.EnvTrunkLandEnabled: "1", trunk.EnvTrunkLandReal: "1",
		}), trunkLandPush(trunk.ExecGit{}, repo, "origin", "stickland1101/bridge", false))
		if err != nil || res.Code != trunk.CodePushFailed || res.Pushed {
			t.Fatalf("push-off=%+v err=%v", res, err)
		}
	})
	if got := remoteMain(t, remote); got != before {
		t.Fatalf("escape hatch moved remote main %s -> %s", before, got)
	}
}

// TestTrunkLandPushRefusesOtherRefs makes the push closure itself reject beta
// or any ref other than main, independent of the CLI flag guard.
func TestTrunkLandPushRefusesOtherRefs(t *testing.T) {
	repo, remote := newTrunkLandFixture(t)
	cand := trunkLandCandidate(t, repo)
	before := remoteMain(t, remote)
	push := trunkLandPush(trunk.ExecGit{}, repo, "origin", "stickland1101/bridge", true)
	if push == nil {
		t.Fatal("push capability must be non-nil")
	}
	if err := push(context.Background(), "stickland1101/bridge", "refs/heads/beta", cand.ParentSHA, cand.HeadSHA); err == nil {
		t.Fatal("push to beta must be refused")
	}
	if err := push(context.Background(), "other/repo", "refs/heads/main", cand.ParentSHA, cand.HeadSHA); err == nil {
		t.Fatal("push for a non-whitelisted repo must be refused")
	}
	if got := remoteMain(t, remote); got != before {
		t.Fatalf("refused push moved remote main %s -> %s", before, got)
	}
}

// TestTrunkLandPushOnlyForMainRef keeps the CLI guard explicit: the composite
// gate may run against beta for shadow evidence, but never arms push there.
func TestTrunkLandPushOnlyForMainRef(t *testing.T) {
	for _, tc := range []struct {
		ref  string
		want bool
	}{
		{"main", true}, {"refs/heads/main", true},
		{"beta", false}, {"refs/heads/beta", false}, {"", false},
	} {
		if got := trunkLandPushArmed(true, tc.ref); got != tc.want {
			t.Errorf("trunkLandPushArmed(true, %q)=%v want %v", tc.ref, got, tc.want)
		}
	}
	if trunkLandPushArmed(false, "refs/heads/main") {
		t.Error("push must stay off when the flag is off")
	}
}

func TestTrunkLandEnvKeepsOnlyLandSwitches(t *testing.T) {
	in := map[string]string{
		trunk.EnvTrunkLandEnabled: "1",
		trunk.EnvTrunkLandReal:    "0",
		"BRIDGE_CRED_TOKEN":       "must-not-be-copied",
	}
	got := trunkLandEnv(func(k string) string { return in[k] })
	if len(got) != 2 || got[trunk.EnvTrunkLandEnabled] != "1" || got[trunk.EnvTrunkLandReal] != "0" {
		t.Fatalf("env=%v want only the two land switches", got)
	}
}
