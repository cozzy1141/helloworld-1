package trunk

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// These are smoke fixtures, not unit fakes: each gate invocation is a real
// subprocess through CommandRunner, so rc/output classification and runner
// selection are exercised end to end.

func writeSmokeScript(t *testing.T, name, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func smokeCandidate(dir string) Candidate {
	return Candidate{
		ParentSHA: strings.Repeat("a", 40),
		HeadSHA:   strings.Repeat("b", 40),
		TreeHash:  strings.Repeat("c", 40),
		Dir:       dir,
	}
}

func TestRealCommandRunnerSwapsOnUnknown(t *testing.T) {
	dir := t.TempDir()
	unknown := CommandRunner{Label: "real-unknown", Path: writeSmokeScript(t, "unknown.sh", `echo "MERGE_GATE=UNKNOWN"; exit 2`)}
	pass := CommandRunner{Label: "real-pass", Path: writeSmokeScript(t, "pass.sh", `echo "MERGE_GATE=PASS"; exit 0`)}
	dec, err := Evaluate(context.Background(), EvaluateRequest{
		Repo: "bridge", TrainID: "train-smoke", Candidate: smokeCandidate(dir),
		Runners: []GateRunner{unknown, pass},
	}, nil, func() time.Time { return time.UnixMilli(1000) })
	if err != nil {
		t.Fatalf("Evaluate: %v", err)
	}
	if dec.Verdict != VerdictGreen || dec.Runner != "real-pass" {
		t.Fatalf("decision=%+v want GREEN from real-pass after UNKNOWN", dec)
	}
}

func TestRealBisectRedIsolatesOffendingChange(t *testing.T) {
	dir := t.TempDir()
	script := writeSmokeScript(t, "bisect.sh", `case ",$SUBSET," in *,c,*) echo "MERGE_GATE=RED"; exit 1;; *) echo "MERGE_GATE=PASS"; exit 0;; esac`)
	changes := []Change{{ChangeID: "a"}, {ChangeID: "b"}, {ChangeID: "c"}, {ChangeID: "d"}}
	kicked, err := BisectRed(context.Background(), changes, func(ctx context.Context, subset []Change) (Verdict, error) {
		ids := make([]string, 0, len(subset))
		for _, c := range subset {
			ids = append(ids, c.ChangeID)
		}
		res, err := (CommandRunner{
			Label: "real-bisect", Path: script, Dir: dir,
			Env: []string{"SUBSET=" + strings.Join(ids, ",")},
		}).Run(ctx, GateRequest{Candidate: smokeCandidate(dir)})
		if err != nil {
			return "", err
		}
		return ClassifyGate(res.RC, res.Output), nil
	})
	if err != nil {
		t.Fatalf("BisectRed: %v", err)
	}
	if len(kicked) != 1 || kicked[0].ChangeID != "c" {
		t.Fatalf("kicked=%v want only c", kicked)
	}
}
