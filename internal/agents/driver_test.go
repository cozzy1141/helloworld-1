package agents

import (
	"strings"
	"testing"
)

func TestCommandCodeDriverRegistered(t *testing.T) {
	d, ok := Get("command-code-remote")
	if !ok {
		t.Fatal("command-code-remote 驱动未登记")
	}
	if d.Install.Kind != InstallNPM {
		t.Errorf("安装来源 = %q, 期望 npm", d.Install.Kind)
	}
	if d.Install.Pin != commandCodePin {
		t.Errorf("pin = %q, 期望 %q", d.Install.Pin, commandCodePin)
	}
	if d.AdapterPath != "/work/commandcode/node_modules/.bin/command-code" {
		t.Errorf("adapter = %q", d.AdapterPath)
	}
	if d.Auth.Kind != AuthGatewayKey {
		t.Errorf("auth = %q, 期望 gateway-key（认证调查结论 b）", d.Auth.Kind)
	}
	if d.Auth.EnvKey != "COMMAND_CODE_API_KEY" {
		t.Errorf("auth env = %q", d.Auth.EnvKey)
	}
	if d.ModelConfig.Model != commandCodeModel {
		t.Errorf("model = %q, 期望 %q", d.ModelConfig.Model, commandCodeModel)
	}
	if d.ModelConfig.Kind != ModelConfig {
		t.Errorf("model kind = %q, 期望 config", d.ModelConfig.Kind)
	}
	if d.Resident {
		t.Error("create 默认应按需（resident=false）")
	}
	// ACP 参数只有子命令 acp；模型与认证走远端配置文件，不走 adapter 参数。
	if got := strings.Join(d.ACPArgs, " "); got != "acp" {
		t.Errorf("ACPArgs = %q, 期望 acp", got)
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
