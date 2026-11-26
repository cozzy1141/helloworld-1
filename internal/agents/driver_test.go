package agents

import (
	"os"
	"strings"
	"testing"
)

func TestCodebuddyDriverRegistered(t *testing.T) {
	d, ok := Get("codebuddy-remote")
	if !ok {
		t.Fatal("codebuddy-remote 驱动未登记")
	}
	if d.Install.Kind != InstallNPM {
		t.Errorf("安装来源 = %q, 期望 npm", d.Install.Kind)
	}
	if d.Install.Pin != codebuddyPin {
		t.Errorf("pin = %q, 期望 %q", d.Install.Pin, codebuddyPin)
	}
	if d.AdapterPath != "/work/codebuddy" {
		t.Errorf("adapter = %q", d.AdapterPath)
	}
	if d.Auth.Kind != AuthGatewayKey {
		t.Errorf("auth = %q, 期望 gateway-key（认证调查结论 a）", d.Auth.Kind)
	}
	if d.Auth.EnvKey != "CODEBUDDY_API_KEY" {
		t.Errorf("auth env = %q", d.Auth.EnvKey)
	}
	if d.Auth.BaseURLEnv != "CODEBUDDY_BASE_URL" {
		t.Errorf("base url env = %q", d.Auth.BaseURLEnv)
	}
	if d.Resident {
		t.Error("create 默认应按需（resident=false）")
	}
	// ACP 参数必须以 --acp 开头且含模型/权限。
	joined := strings.Join(d.ACPArgs, " ")
	if !strings.Contains(joined, "--acp") {
		t.Errorf("ACPArgs 缺 --acp: %v", d.ACPArgs)
	}
	if !strings.Contains(joined, codebuddyModel) {
		t.Errorf("ACPArgs 缺模型 %q: %v", codebuddyModel, d.ACPArgs)
	}
	if !strings.Contains(joined, "bypassPermissions") {
		t.Errorf("ACPArgs 缺 bypassPermissions: %v", d.ACPArgs)
	}
}

func TestAllDriversHaveRequiredFields(t *testing.T) {
	for _, d := range All() {
		if d.RegistryID == "" {
			t.Error("有驱动缺 RegistryID")
		}
		if d.Install.Package == "" && d.Install.Kind != InstallExternal {
			t.Errorf("%s 缺安装包名", d.RegistryID)
		}
		if d.ACPArgs == nil {
			t.Errorf("%s 的 ACPArgs 为 nil", d.RegistryID)
		}
	}
}

func TestNodeSatisfies(t *testing.T) {
	cases := []struct {
		ver, con string
		want     bool
	}{
		{"v24.22.3", ">=18.20.0", true},
		{"v18.20.0", ">=18.20.0", true},
		{"v18.19.9", ">=18.20.0", false},
		{"v20.3.0", ">=20.3", true},
		{"v20.2.0", ">=20.3", false},
		{"v1.2.3", "", true},
	}
	for _, c := range cases {
		if got := nodeSatisfies(c.ver, c.con); got != c.want {
			t.Errorf("nodeSatisfies(%q,%q) = %v, 期望 %v", c.ver, c.con, got, c.want)
		}
	}
}

func TestReadEnvFileVar(t *testing.T) {
	dir := t.TempDir()
	p := dir + "/acp-remote.env"
	content := "# comment\nexport ANTHROPIC_AUTH_TOKEN=sk-test-123\nFOO=bar\n"
	if err := writeFileForTest(p, content); err != nil {
		t.Fatal(err)
	}
	if got := readEnvFileVar(p, "ANTHROPIC_AUTH_TOKEN"); got != "sk-test-123" {
		t.Errorf("读到 %q，期望 sk-test-123", got)
	}
	if got := readEnvFileVar(p, "FOO"); got != "bar" {
		t.Errorf("FOO = %q", got)
	}
	if got := readEnvFileVar(p, "MISSING"); got != "" {
		t.Errorf("缺失键应返回空，得到 %q", got)
	}
	if got := readEnvFileVar(dir+"/nope.env", "X"); got != "" {
		t.Errorf("文件不存在应返回空，得到 %q", got)
	}
}

func TestGatewayKeyRequiresKey(t *testing.T) {
	d, _ := Get("codebuddy-remote")
	// 清掉环境变量，指向不存在的 env 文件，必须报错（绝不返回空 key 当通过）。
	t.Setenv(d.Auth.EnvKey, "")
	saved := d.Auth.GatewayEnvFile
	d.Auth.GatewayEnvFile = "/nonexistent/path/acp-remote.env"
	defer func() { d.Auth.GatewayEnvFile = saved }()

	key, _, err := GatewayKey(d)
	if err == nil {
		t.Fatalf("没有 key 时 GatewayKey 应报错，却返回 key=%q", key)
	}
	if !strings.Contains(err.Error(), "CODEBUDDY_API_KEY") && !strings.Contains(err.Error(), "认证") {
		t.Errorf("错误应说明需要什么认证: %v", err)
	}
}

func TestGatewayKeyFromEnv(t *testing.T) {
	d, _ := Get("codebuddy-remote")
	t.Setenv(d.Auth.EnvKey, "sk-explicit")
	key, base, err := GatewayKey(d)
	if err != nil {
		t.Fatalf("环境变量给了 key 却报错: %v", err)
	}
	if key != "sk-explicit" {
		t.Errorf("key = %q", key)
	}
	if base != d.Auth.BaseURL {
		t.Errorf("base = %q", base)
	}
}

func TestGatewayKeyFromFile(t *testing.T) {
	d, _ := Get("codebuddy-remote")
	t.Setenv(d.Auth.EnvKey, "")
	dir := t.TempDir()
	p := dir + "/acp-remote.env"
	if err := writeFileForTest(p, "export ANTHROPIC_AUTH_TOKEN=sk-from-file\n"); err != nil {
		t.Fatal(err)
	}
	d.Auth.GatewayEnvFile = p
	key, _, err := GatewayKey(d)
	if err != nil {
		t.Fatalf("env 文件有 key 却报错: %v", err)
	}
	if key != "sk-from-file" {
		t.Errorf("key = %q", key)
	}
}

func writeFileForTest(path, content string) error {
	return os.WriteFile(path, []byte(content), 0o600)
}
