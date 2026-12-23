package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/preflight"
)

func TestSpawnCandidateIssueClassificationSingleSource(t *testing.T) {
	kinds := []spawnCandidateIssueKind{
		spawnIssueCheckoutMissing,
		spawnIssueCheckoutProbe,
		spawnIssueLeaseTokenMissing,
		spawnIssueLeaseTokenInvalid,
		spawnIssueLeaseTokenUnmapped,
		spawnIssueRepoBindingFailed,
		spawnIssueCredentialConfig,
	}
	for _, kind := range kinds {
		got := classifySpawnCandidateIssue(kind)
		want := spawnCandidateClassPermanent
		if kind == spawnIssueCheckoutProbe {
			want = spawnCandidateClassTransient
		}
		if got != want {
			t.Fatalf("classifySpawnCandidateIssue(%s)=%s want %s", kind, got, want)
		}
	}
}

func TestPrecheckSpawnCandidateLeaseTokenStates(t *testing.T) {
	dir := t.TempDir()
	repo := "stickland1101/colab-lab.git"
	newRunner := func(tokenPath string) *acpRunner {
		return &acpRunner{
			cfg: &acpConfig{localCwd: dir},
			credDispatch: &credDispatchIssuer{cfg: credDispatchConfig{
				Mode:           credDispatchModeLease,
				LeaseTokenFile: tokenPath,
				Spec:           credbroker.DispatchSpec{Repo: repo},
				RepoPinned:     true,
			}},
		}
	}
	ctx := context.Background()
	target := preflight.Target{Backend: client.Backend{Name: "temp-mirror"}}

	missing := filepath.Join(dir, "missing.token")
	defect := newRunner(missing).precheckSpawnCandidate(ctx, nil, target)
	if defect == nil || len(defect.Issues) != 1 || defect.Issues[0].Kind != spawnIssueLeaseTokenMissing {
		t.Fatalf("missing token defect=%+v want %s", defect, spawnIssueLeaseTokenMissing)
	}

	badMode := filepath.Join(dir, "badmode.token")
	if err := os.WriteFile(badMode, []byte("tok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(badMode, 0o644); err != nil {
		t.Fatal(err)
	}
	defect = newRunner(badMode).precheckSpawnCandidate(ctx, nil, target)
	if defect == nil || len(defect.Issues) != 1 || defect.Issues[0].Kind != spawnIssueLeaseTokenInvalid {
		t.Fatalf("bad mode token defect=%+v want %s", defect, spawnIssueLeaseTokenInvalid)
	}

	empty := filepath.Join(dir, "empty.token")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	defect = newRunner(empty).precheckSpawnCandidate(ctx, nil, target)
	if defect == nil || len(defect.Issues) != 1 || defect.Issues[0].Kind != spawnIssueLeaseTokenInvalid {
		t.Fatalf("empty token defect=%+v want %s", defect, spawnIssueLeaseTokenInvalid)
	}

	good := filepath.Join(dir, "good.token")
	if err := os.WriteFile(good, []byte("tok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if defect := newRunner(good).precheckSpawnCandidate(ctx, nil, target); defect != nil {
		t.Fatalf("valid token should pass precheck, got %+v", defect)
	}
}
