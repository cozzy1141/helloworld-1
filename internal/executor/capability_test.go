package executor

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/execcap"
)

func TestPolicyCapabilitiesDeclaration(t *testing.T) {
	dir := t.TempDir()
	token := filepath.Join(dir, "token")
	if err := os.WriteFile(token, []byte(strings.Repeat("x", 32)), 0o600); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "mac-1.json")
	raw := `{"version":1,"name":"mac-1","kind":"resident","token_file":"` + token + `",` +
		`"capabilities":{"os":"darwin","arch":"arm64","shell":"zsh","path_style":"posix",` +
		`"process_model":"posix-process-group","signals":["SIGTERM","kill"],"service_manager":"launchd"}}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if p.Capabilities.OS != "darwin" || p.Capabilities.EnvType != "resident" ||
		len(p.Capabilities.Signals) != 2 || p.Capabilities.Signals[1] != "term" {
		t.Fatalf("capabilities = %+v", p.Capabilities)
	}
	entry := desiredBackend(p, nil)
	caps, ok := entry["capabilities"].(map[string]any)
	if !ok || caps["os"] != "darwin" || caps["service_manager"] != "launchd" || caps["env_type"] != "resident" {
		t.Fatalf("backends entry capabilities = %v", entry["capabilities"])
	}
	// 未声明 capabilities 的旧策略不写该键（apply 零回归）。
	legacy := Policy{Name: "old", TokenFile: token}
	legacy.normalize()
	if _, ok := desiredBackend(legacy, nil)["capabilities"]; ok {
		t.Fatal("legacy policy must not gain capabilities key")
	}
	// 非法枚举在注册校验时拒绝。
	bad := p
	bad.Capabilities = execcap.Capability{EnvType: "cloud"}
	if err := bad.Validate(); err == nil {
		t.Fatal("invalid env_type must fail policy validation")
	}
}
