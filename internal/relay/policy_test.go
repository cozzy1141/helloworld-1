package relay

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDeclarationRejectsUndeclaredToolWithLocation(t *testing.T) {
	decl := Declaration{
		Source:  "taskbook://gugu-ask-sandbox-20261211/lane-c.yaml",
		Tools:   []string{"read_file", "delegate_to_agent"},
		Domains: []string{"example.com", "*.allowed.test"},
	}
	if err := decl.CheckTool("read_file"); err != nil {
		t.Fatalf("declared tool rejected: %v", err)
	}
	err := decl.CheckTool("workspace_bash")
	if !errors.Is(err, ErrSandboxDenied) {
		t.Fatalf("undeclared tool err=%v", err)
	}
	for _, part := range []string{"tool-not-declared", "tools[]", "workspace_bash", decl.Source} {
		if !strings.Contains(err.Error(), part) {
			t.Fatalf("error %q missing locator %q", err, part)
		}
	}
	if err := decl.CheckArguments(map[string]any{
		"url": "https://blocked.example.org/x",
	}); !errors.Is(err, ErrSandboxDenied) || !strings.Contains(err.Error(), "domains[]") {
		t.Fatalf("undeclared domain err=%v", err)
	}
	if err := decl.CheckArguments(map[string]any{
		"url": "https://sub.allowed.test/x",
	}); err != nil {
		t.Fatalf("declared wildcard domain rejected: %v", err)
	}
}

func TestStagedCredentialFingerprintMismatchRejectsUse(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, ".git-credentials")
	if err := os.WriteFile(path, []byte("staged-credential-v1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	approved, err := FingerprintFile(path)
	if err != nil || approved.SHA256 == "" {
		t.Fatalf("FingerprintFile: %+v err=%v", approved, err)
	}
	guard := NewCredentialGuard(approved)
	if err := guard.Use(path); err != nil || !guard.Verified() {
		t.Fatalf("approved credential rejected: %v", err)
	}

	// 中间被换成另一份内容：指纹不符，拒绝使用。
	if err := os.WriteFile(path, []byte("swapped-credential-v2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	err = guard.Use(path)
	if !errors.Is(err, ErrCredentialMismatch) {
		t.Fatalf("swapped credential err=%v", err)
	}
	for _, part := range []string{approved.SHA256, "changed since approval"} {
		if !strings.Contains(err.Error(), part) {
			t.Fatalf("mismatch error %q missing %q", err, part)
		}
	}
	// 换源也拒：同一内容放到另一路径，来源对不上。
	other := filepath.Join(dir, "other-credentials")
	if err := os.WriteFile(other, []byte("staged-credential-v1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyStagedCredential(other, approved); !errors.Is(err, ErrCredentialMismatch) {
		t.Fatalf("swapped source err=%v", err)
	}
}

func TestRevokeSingleToolDowngradesInflightLanesOnly(t *testing.T) {
	decl := Declaration{
		Source: "rule://blocked-tools/lane-c",
		Tools:  []string{"read_file", "workspace_bash", "delegate_to_agent"},
	}
	lanes := NewLaneRegistry()
	if err := lanes.Open("lane-1", "session-A", "workspace_bash"); err != nil {
		t.Fatal(err)
	}
	if err := lanes.Open("lane-2", "session-B", "read_file"); err != nil {
		t.Fatal(err)
	}
	p := NewToolPolicy(decl, lanes)
	if err := p.Check("workspace_bash"); err != nil {
		t.Fatalf("pre-revoke check: %v", err)
	}

	downgraded := p.Revoke("workspace_bash", "per-tool permission withdrawn by lane declaration")
	if len(downgraded) != 1 || downgraded[0].LaneID != "lane-1" {
		t.Fatalf("downgraded lanes = %+v", downgraded)
	}
	if downgraded[0].Status != LaneBlocked ||
		!strings.Contains(downgraded[0].Reason, "per-tool permission withdrawn") {
		t.Fatalf("downgrade must report BLOCKED + reason: %+v", downgraded[0])
	}
	if !downgraded[0].RecordPreserved || downgraded[0].SessionID != "session-A" {
		t.Fatalf("session record lost: %+v", downgraded[0])
	}
	st, ok := lanes.Get("lane-1")
	if !ok || st.Status != LaneBlocked || st.SessionID != "session-A" || st.Tool != "workspace_bash" {
		t.Fatalf("lane-1 not downgraded in place: %+v ok=%v", st, ok)
	}

	// 其他工具不受影响；被收回工具报明确 BLOCKED 原因。
	if err := p.Check("read_file"); err != nil {
		t.Fatalf("other tool affected by revoke: %v", err)
	}
	if err := p.Check("delegate_to_agent"); err != nil {
		t.Fatalf("unrelated tool affected by revoke: %v", err)
	}
	err := p.Check("workspace_bash")
	if !errors.Is(err, ErrSandboxDenied) || !strings.Contains(err.Error(), "permission withdrawn") {
		t.Fatalf("revoked tool err=%v", err)
	}
	if g, ok := p.GrantView("workspace_bash"); !ok || g.Allowed {
		t.Fatalf("revoked grant still allowed: %+v ok=%v", g, ok)
	}
	if g, ok := p.GrantView("read_file"); !ok || !g.Allowed {
		t.Fatalf("other grant changed: %+v ok=%v", g, ok)
	}

	// BLOCKED lane 不能靠重新 Open 绕过收权。
	if err := lanes.Open("lane-1", "session-A", "workspace_bash"); err == nil {
		t.Fatal("blocked lane reopened without permission")
	}
	// 恢复只影响单项。
	p.Restore("workspace_bash")
	if err := p.Check("workspace_bash"); err != nil {
		t.Fatalf("restore failed: %v", err)
	}
}
