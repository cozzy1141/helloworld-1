package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/verify"
)

// Mutation hardening for kernel6 caller (frozen kernel6_test.go unchanged).
func TestKernel6ReadInputsFiles(t *testing.T) {
	dir := t.TempDir()
	a := filepath.Join(dir, "a.json")
	b := filepath.Join(dir, "b.json")
	if err := os.WriteFile(a, []byte(kernel6ValidEnvelope), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(b, []byte(kernel6ValidEnvelope), 0o644); err != nil {
		t.Fatal(err)
	}
	inputs, err := kernel6ReadInputs([]string{a, b})
	if err != nil || len(inputs) != 2 || string(inputs[0]) != kernel6ValidEnvelope || string(inputs[1]) != kernel6ValidEnvelope {
		t.Fatalf("readInputs files: %v %d", err, len(inputs))
	}
	if _, err := kernel6ReadInputs([]string{filepath.Join(dir, "missing.json")}); err == nil {
		t.Fatal("readInputs missing file must error")
	}
	out := captureStdout(t, func() {
		cmdKernel6([]string{"judge-envelope", a, b})
	})
	if !strings.Contains(out, `"duplicate":true`) || !strings.Contains(out, `"duplicate":false`) {
		t.Fatalf("cmd multi-file dedup missing:\n%s", out)
	}
}

func TestKernel6JudgeOneDirect(t *testing.T) {
	reg := verify.NewRegistry()
	r, err := kernel6JudgeOne(reg, []byte(kernel6ValidEnvelope))
	if err != nil || r.State != "deliverable" || r.Duplicate || !r.Shadow {
		t.Fatalf("judgeOne first: %+v %v", r, err)
	}
	r2, err := kernel6JudgeOne(reg, []byte(kernel6ValidEnvelope))
	if err != nil || !r2.Duplicate || r2.Hash != r.Hash {
		t.Fatalf("judgeOne dup: %+v %v", r2, err)
	}
	if _, err := kernel6JudgeOne(reg, []byte(`{"surprise":1}`)); err == nil {
		t.Fatal("judgeOne strict parse must error")
	}
	blocked := strings.Replace(kernel6ValidEnvelope, `"verdict":"deliverable"`, `"verdict":"blocked","reasons":["no cred"]`, 1)
	r3, err := kernel6JudgeOne(verify.NewRegistry(), []byte(blocked))
	if err != nil || r3.State != "blocked" || len(r3.Reasons) != 1 || r3.Reasons[0] != "no cred" {
		t.Fatalf("judgeOne blocked: %+v %v", r3, err)
	}
}
