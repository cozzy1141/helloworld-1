package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBranchClassifyCLI(t *testing.T) {
	var out, errOut bytes.Buffer
	if rc := branchMain([]string{"classify", "fix/topic-20261222", "main"}, &out, &errOut); rc != 0 {
		t.Fatalf("canonical rc=%d out=%q err=%q", rc, out.String(), errOut.String())
	}
	if !strings.Contains(out.String(), "reason=ok") || !strings.Contains(out.String(), "reason=protected-main") {
		t.Fatalf("canonical output=%q", out.String())
	}
	out.Reset()
	if rc := branchMain([]string{"classify", "fix/topic-20261222", "investigate/x-20261222"}, &out, &errOut); rc != 3 {
		t.Fatalf("invalid/legacy rc=%d want 3", rc)
	}
	if !strings.Contains(out.String(), "legacy=true") {
		t.Fatalf("legacy output=%q", out.String())
	}
}

func TestBranchSLACLIExitCodes(t *testing.T) {
	dir := t.TempDir()
	write := func(name, body string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	create := `{"branch":"fix/topic-20261222","kind":"create","at":"2026-12-22T00:00:00Z","source":"fixture"}`
	merged := create + "\n" + `{"branch":"fix/topic-20261222","kind":"merged","at":"2026-12-22T01:00:00Z","source":"fixture"}`
	rebuild := merged + "\n" + `{"branch":"fix/topic-20261222","kind":"delete","at":"2026-12-22T02:00:00Z","source":"fixture"}` + "\n" +
		`{"branch":"fix/topic-20261222","kind":"recreate","at":"2026-12-22T10:00:00Z","source":"fixture"}`
	tests := []struct {
		name string
		body string
		now  string
		want int
		text string
	}{
		{"exactly 2h pending", create, "2026-12-22T02:00:00Z", 0, "state: pending"},
		{"2h+1s warn", create, "2026-12-22T02:00:01Z", 10, "state: warn"},
		{"6h+1s p0", create, "2026-12-22T06:00:01Z", 11, "state: p0"},
		{"exactly 24h p0", create, "2026-12-23T00:00:00Z", 11, "state: p0"},
		{"24h+1s zombie", create, "2026-12-23T00:00:01Z", 13, "state: zombie-candidate"},
		{"merged overdue", merged, "2026-12-22T03:00:01Z", 12, "state: overdue"},
		{"rebuild resets", rebuild, "2026-12-22T12:00:00Z", 0, "anchor: recreate"},
		{"missing events unknown", "", "2026-12-22T12:00:00Z", 14, "state: unknown"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var out, errOut bytes.Buffer
			args := []string{"sla", "-branch", "fix/topic-20261222", "-events", write(tt.name+".jsonl", tt.body), "-now", tt.now}
			if rc := branchMain(args, &out, &errOut); rc != tt.want {
				t.Fatalf("rc=%d want %d out=%q err=%q", rc, tt.want, out.String(), errOut.String())
			}
			if !strings.Contains(out.String(), tt.text) {
				t.Fatalf("output=%q want substring %q", out.String(), tt.text)
			}
		})
	}
}
