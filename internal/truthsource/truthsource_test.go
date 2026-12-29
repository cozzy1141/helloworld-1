package truthsource

import (
	"os"
	"path/filepath"
	"testing"
)

func write(t *testing.T, dir, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestProjectVaultIsTruth(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "vault.json", `{"version":1,"entries":{"colab/account/a":{},"colab/account/b":{},"colab/oauth":{},"admin/secret":{}}}`)
	write(t, dir, "rotation.json", `{"enabled":false,"accounts":{"a":{},"b":{}}}`)
	write(t, dir, "state.json", `{"accounts":{"a":{},"b":{}}}`)
	p := Project(dir)
	if p.Status != StatusOK || p.Accounts == nil || *p.Accounts != 2 {
		t.Fatalf("want ok accounts=2, got %+v", p)
	}
	if !p.Consistent {
		t.Fatalf("want consistent, got %+v", p)
	}
}

func TestProjectMissingVaultIsUnknownNotZero(t *testing.T) {
	p := Project(t.TempDir())
	if p.Status != StatusUnknown || p.Accounts != nil {
		t.Fatalf("missing must be UNKNOWN nil, got %+v", p)
	}
}

func TestProjectMismatchFlaggedVaultWins(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "vault.json", `{"entries":{"colab/account/a":{},"colab/account/b":{},"colab/account/c":{}}}`)
	write(t, dir, "rotation.json", `{"accounts":{"a":{}}}`)
	write(t, dir, "state.json", `{"accounts":{"a":{},"b":{}}}`)
	p := Project(dir)
	if p.Accounts == nil || *p.Accounts != 3 || p.Consistent {
		t.Fatalf("vault wins=3 inconsistent, got %+v", p)
	}
}

func TestProjectInvalidVaultUnknown(t *testing.T) {
	dir := t.TempDir()
	write(t, dir, "vault.json", `{bad`)
	if p := Project(dir); p.Status != StatusUnknown || p.Accounts != nil {
		t.Fatalf("invalid vault UNKNOWN, got %+v", p)
	}
	write(t, dir, "vault.json", `{"entries":{}}`)
	if p := Project(dir); p.Status != StatusOK || p.Accounts == nil || *p.Accounts != 0 {
		t.Fatalf("observed empty = ok 0, got %+v", p)
	}
}

func TestDefaultDirEnv(t *testing.T) {
	t.Setenv("BRIDGE_COLAB_CONFIG_DIR", "/x/colab")
	if DefaultDir() != "/x/colab" {
		t.Fatalf("env wins, got %s", DefaultDir())
	}
}
