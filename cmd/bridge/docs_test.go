package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/docbundle"
	"github.com/stickland1101/bridge/internal/trunkdocs"
)

func TestCmdDocsBundleWritesManifestAndReadableDocs(t *testing.T) {
	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "README.md"), []byte("# lease guide\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "stage")
	js := captureStdout(t, func() {
		cmdDocs([]string{"bundle", "-dir", src, "-out", out, "-json"})
	})
	var m docbundle.Manifest
	if err := json.Unmarshal([]byte(js), &m); err != nil {
		t.Fatalf("解析 CLI JSON: %v\n%s", err, js)
	}
	if len(m.Files) != 1 || m.Files[0].LogicalPath != docbundle.DefaultPrefix+"/README.md" {
		t.Fatalf("manifest 文件列表不对: %+v", m.Files)
	}
	if err := m.Validate(); err != nil {
		t.Fatalf("manifest 校验: %v", err)
	}
	body, err := os.ReadFile(filepath.Join(out, filepath.FromSlash(m.Files[0].LogicalPath)))
	if err != nil {
		t.Fatalf("读 bundle 文档: %v", err)
	}
	if !strings.Contains(string(body), "lease guide") {
		t.Fatalf("bundle 内容不对: %q", body)
	}
	if _, err := os.Stat(filepath.Join(out, docbundle.ManifestFile)); err != nil {
		t.Fatalf("缺 manifest.json: %v", err)
	}
}

func runDocsGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=docs-cli", "GIT_AUTHOR_EMAIL=docs-cli@example.invalid",
		"GIT_COMMITTER_NAME=docs-cli", "GIT_COMMITTER_EMAIL=docs-cli@example.invalid",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

func writeDocsCLIFile(t *testing.T, root, rel, content string) {
	t.Helper()
	p := filepath.Join(root, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func newDocsCLIRepo(t *testing.T) string {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	dir := t.TempDir()
	runDocsGit(t, dir, "init", "-q", "-b", "main")
	runDocsGit(t, dir, "config", "user.name", "docs-cli")
	runDocsGit(t, dir, "config", "user.email", "docs-cli@example.invalid")
	writeDocsCLIFile(t, dir, "docs/adr/0001-base.md", string(adrDocForCLI(1, "Base")))
	runDocsGit(t, dir, "add", ".")
	runDocsGit(t, dir, "commit", "-q", "-m", "base")
	runDocsGit(t, dir, "checkout", "-q", "-b", "fix/docs")
	return dir
}

func adrDocForCLI(number int, title string) []byte {
	return []byte(fmt.Sprintf("---\nkind: adr\nnumber: %d\ntitle: %s\nstatus: accepted\ncreated: 2026-12-22\n---\n\n# %s\n", number, title, title))
}

// TestDocsGateCLIRealGit drives the real merge-base diff: clean docs are
// docs-light (rc 0), a mixed commit downgrades the whole branch (rc 3), and a
// deleted doc rejects (rc 4).
func TestDocsGateCLIRealGit(t *testing.T) {
	dir := newDocsCLIRepo(t)
	writeDocsCLIFile(t, dir, "docs/adr/0002-clean.md", string(adrDocForCLI(2, "Clean")))
	runDocsGit(t, dir, "add", ".")
	runDocsGit(t, dir, "commit", "-q", "-m", "clean docs")

	dec, code, err := runDocsGate([]string{"-dir", dir, "-base", "main", "-head", "fix/docs", "-lane-claim", "docs-light"})
	if err != nil {
		t.Fatal(err)
	}
	if code != 0 || dec.Verdict != trunkdocs.VerdictLight {
		t.Fatalf("clean diff = %+v rc=%d", dec, code)
	}
	if len(dec.IgnoredClaims) == 0 {
		t.Fatal("lane claim was not recorded as ignored")
	}

	writeDocsCLIFile(t, dir, "internal/mixed.go", "package internal\n")
	runDocsGit(t, dir, "add", ".")
	runDocsGit(t, dir, "commit", "-q", "-m", "mixed")
	dec, code, err = runDocsGate([]string{"-dir", dir, "-base", "main", "-head", "fix/docs"})
	if err != nil {
		t.Fatal(err)
	}
	if code != 3 || dec.Verdict != trunkdocs.VerdictDowngrade {
		t.Fatalf("mixed diff = %+v rc=%d", dec, code)
	}

	runDocsGit(t, dir, "checkout", "-q", "main")
	runDocsGit(t, dir, "checkout", "-q", "-b", "fix/delete")
	runDocsGit(t, dir, "rm", "-q", "docs/adr/0001-base.md")
	runDocsGit(t, dir, "commit", "-q", "-m", "delete doc")
	dec, code, err = runDocsGate([]string{"-dir", dir, "-base", "main", "-head", "fix/delete"})
	if err != nil {
		t.Fatal(err)
	}
	if code != 4 || dec.Verdict != trunkdocs.VerdictReject {
		t.Fatalf("delete diff = %+v rc=%d", dec, code)
	}
}

// TestDocsIndexAndNumberCLI runs the real subcommands against a real unified DB.
func TestDocsIndexAndNumberCLI(t *testing.T) {
	root := t.TempDir()
	writeDocsCLIFile(t, root, "docs/adr/0001-a.md", string(adrDocForCLI(1, "A")))
	db := filepath.Join(t.TempDir(), "bridge.db")
	lock := filepath.Join(t.TempDir(), "docs.lock")

	out := captureStdout(t, func() {
		cmdDocs([]string{"index", "-dir", root, "-db", db, "-lock", lock, "-json"})
	})
	if !strings.Contains(out, `"written": true`) {
		t.Fatalf("index JSON = %s", out)
	}
	if _, err := os.Stat(filepath.Join(root, "docs/adr/INDEX.md")); err != nil {
		t.Fatalf("INDEX.md not written: %v", err)
	}
	out = captureStdout(t, func() {
		cmdDocs([]string{"index", "-dir", root, "-db", db, "-lock", lock, "-json"})
	})
	if !strings.Contains(out, `"debounced": true`) {
		t.Fatalf("second index run must debounce: %s", out)
	}

	numOut := captureStdout(t, func() {
		cmdDocs([]string{"number", "reserve", "-db", db, "-kind", "adr", "-path", "docs/adr/0001-a.md", "-json"})
	})
	var got struct {
		Kind   string `json:"kind"`
		Number int    `json:"number"`
		Path   string `json:"path"`
	}
	if err := json.Unmarshal([]byte(numOut), &got); err != nil {
		t.Fatalf("number JSON: %v\n%s", err, numOut)
	}
	if got.Kind != "adr" || got.Number != 1 || got.Path != "docs/adr/0001-a.md" {
		t.Fatalf("reserved = %+v", got)
	}
}
