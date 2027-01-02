package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRunOnceIdleAndBrokerError(t *testing.T) {
	dir := t.TempDir()
	env := map[string]string{
		"DEPLOY_AGENT_CLAIM_DIR":    filepath.Join(dir, "claims"),
		"DEPLOY_AGENT_RECEIPT_DIR":  filepath.Join(dir, "receipts"),
		"DEPLOY_AGENT_STATE":        filepath.Join(dir, "state.json"),
		"DEPLOY_AGENT_DISABLE_FILE": filepath.Join(dir, "disabled"),
	}
	getenv := func(k string) string { return env[k] }
	var stderr bytes.Buffer
	if rc := run([]string{"-once"}, getenv, &stderr); rc != 0 {
		t.Fatalf("idle once rc=%d stderr=%q", rc, stderr.String())
	}
	stderr.Reset()
	if rc := run([]string{"-once", "-source", "broker"}, getenv, &stderr); rc != 1 {
		t.Fatalf("broker rc=%d stderr=%q", rc, stderr.String())
	}
	if !strings.Contains(stderr.String(), "not wired") {
		t.Fatalf("stderr=%q", stderr.String())
	}
	if rc := run([]string{"-bogus-flag"}, getenv, &stderr); rc != 2 {
		t.Fatalf("bad flag rc=%d", rc)
	}
	// disable file present: once is a queued no-op, still rc 0
	if err := os.WriteFile(env["DEPLOY_AGENT_DISABLE_FILE"], []byte("1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if rc := run([]string{"-once"}, getenv, &stderr); rc != 0 {
		t.Fatalf("disabled rc=%d", rc)
	}
}
