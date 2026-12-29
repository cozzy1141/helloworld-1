package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/artifact"
)

// Scenario table (plan-df391f85 caller wiring, then_hash 460e4961):
// dry-run ready (source==embedded)      -> ready_to_delete, file kept, ensure not called
// apply ready                           -> ready_to_delete, file removed, backup kept, ensure called
// keep (source==override old sha)       -> keep_override, file kept even with apply
// unknown source sha                    -> unknown, file kept even with apply
// no override file                      -> no_override, no error
// invalid override JSON                 -> unknown + error, file kept
// apply ready but ensureVerify fails    -> error, override restored

func writeOverrideExitFixture(t *testing.T) (path, embeddedSHA, oldSHA string) {
	t.Helper()
	emb, err := artifact.Default()
	if err != nil {
		t.Fatalf("embedded manifest: %v", err)
	}
	override := *emb
	override.Artifacts = append([]artifact.Spec(nil), emb.Artifacts...)
	for i := range override.Artifacts {
		if override.Artifacts[i].Name != artifact.OverrideArtifactName {
			continue
		}
		embeddedSHA = override.Artifacts[i].SHA256
		flip := byte('0')
		if embeddedSHA[0] == '0' {
			flip = '1'
		}
		oldSHA = string(flip) + embeddedSHA[1:]
		override.Artifacts[i].SHA256 = oldSHA
	}
	if embeddedSHA == "" || oldSHA == "" || oldSHA == embeddedSHA {
		t.Fatalf("embedded %s spec missing/invalid sha %q", artifact.OverrideArtifactName, embeddedSHA)
	}
	raw, err := json.Marshal(override)
	if err != nil {
		t.Fatal(err)
	}
	path = filepath.Join(t.TempDir(), "artifacts.json")
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return path, embeddedSHA, oldSHA
}

func TestRunArtifactOverrideExitDryRunReadyKeepsFile(t *testing.T) {
	path, embeddedSHA, _ := writeOverrideExitFixture(t)
	called := false
	v, err := runArtifactOverrideExit(path, embeddedSHA, false, func() error { called = true; return nil })
	if err != nil {
		t.Fatal(err)
	}
	if v.State != artifact.OverrideReadyToDelete || !v.CanDelete {
		t.Fatalf("verdict=%+v want ready_to_delete can_delete", v)
	}
	if called {
		t.Fatal("dry-run must not call ensureVerify")
	}
	if v.BackupPath != "" {
		t.Fatalf("dry-run must not create backup, got %q", v.BackupPath)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("dry-run must keep override file: %v", err)
	}
}

func TestRunArtifactOverrideExitApplyReadyDeletesAndBacksUp(t *testing.T) {
	path, embeddedSHA, oldSHA := writeOverrideExitFixture(t)
	called := false
	v, err := runArtifactOverrideExit(path, embeddedSHA, true, func() error { called = true; return nil })
	if err != nil {
		t.Fatal(err)
	}
	if v.State != artifact.OverrideReadyToDelete || !called {
		t.Fatalf("verdict=%+v ensureCalled=%v want ready + ensure called", v, called)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("apply ready must remove override, stat err=%v", err)
	}
	if v.BackupPath == "" {
		t.Fatal("apply ready must report backup path")
	}
	raw, err := os.ReadFile(v.BackupPath)
	if err != nil {
		t.Fatalf("backup must exist: %v", err)
	}
	if !strings.Contains(string(raw), oldSHA) {
		t.Fatal("backup must retain original override content")
	}
}

func TestRunArtifactOverrideExitKeepDoesNotTouch(t *testing.T) {
	path, _, oldSHA := writeOverrideExitFixture(t)
	called := false
	v, err := runArtifactOverrideExit(path, oldSHA, true, func() error { called = true; return nil })
	if err != nil {
		t.Fatal(err)
	}
	if v.State != artifact.OverrideKeep || v.CanDelete || called {
		t.Fatalf("verdict=%+v ensureCalled=%v want keep_override untouched", v, called)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("keep must retain override file: %v", err)
	}
}

func TestRunArtifactOverrideExitUnknownSourceDoesNotTouch(t *testing.T) {
	path, _, _ := writeOverrideExitFixture(t)
	for _, source := range []string{"", "not-a-sha"} {
		called := false
		v, err := runArtifactOverrideExit(path, source, true, func() error { called = true; return nil })
		if err != nil {
			t.Fatal(err)
		}
		if v.State != artifact.OverrideUnknown || v.CanDelete || called {
			t.Fatalf("source=%q verdict=%+v ensureCalled=%v want unknown untouched", source, v, called)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("unknown source must retain override file: %v", err)
		}
	}
}

func TestRunArtifactOverrideExitMissingAndInvalid(t *testing.T) {
	dir := t.TempDir()
	called := false
	v, err := runArtifactOverrideExit(filepath.Join(dir, "artifacts.json"), strings.Repeat("a", 64), true,
		func() error { called = true; return nil })
	if err != nil || v.State != artifact.OverrideNone || called {
		t.Fatalf("missing: verdict=%+v err=%v ensureCalled=%v want no_override", v, err, called)
	}

	path := filepath.Join(dir, "bad.json")
	if err := os.WriteFile(path, []byte("{bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	v, err = runArtifactOverrideExit(path, strings.Repeat("a", 64), false, nil)
	if err == nil || v.State != artifact.OverrideUnknown {
		t.Fatalf("invalid: verdict=%+v err=%v want unknown + error", v, err)
	}
	if _, serr := os.Stat(path); serr != nil {
		t.Fatalf("invalid override must be kept: %v", serr)
	}
}

func TestRunArtifactOverrideExitEnsureFailureRollsBack(t *testing.T) {
	path, embeddedSHA, _ := writeOverrideExitFixture(t)
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	v, err := runArtifactOverrideExit(path, embeddedSHA, true, func() error {
		return errors.New("ensure boom")
	})
	if err == nil || !strings.Contains(err.Error(), "ensure boom") {
		t.Fatalf("verdict=%+v err=%v want ensure failure surfaced", v, err)
	}
	after, rerr := os.ReadFile(path)
	if rerr != nil || string(after) != string(before) {
		t.Fatalf("rollback must restore override: err=%v equal=%v", rerr, string(after) == string(before))
	}
}
