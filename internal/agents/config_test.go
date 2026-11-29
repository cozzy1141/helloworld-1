package agents

import (
	"strings"
	"testing"
)

func TestCommandCodeProvidersRejectsArrayModels(t *testing.T) {
	raw := []byte(`{
	  "providers": {
	    "gptload": {
	      "api": "openai-completions",
	      "baseURL": "https://gptload.stickland.top/v1",
	      "apiKey": "$COMMAND_CODE_GPTLOAD_API_KEY",
	      "headers": {"x-opencode-session": "00000000-0000-4000-8000-000000000001"},
	      "models": [{"id": "deepseek-flash"}]
	    }
	  }
	}`)
	d, ok := Get("command-code-remote")
	if !ok {
		t.Fatal("command-code-remote 未登记")
	}
	rendered := map[string][]byte{"providers.json": raw}
	if err := ValidateConfigs(d, rendered); err == nil {
		t.Fatal("数组式 models 应被拒绝")
	} else {
		msg := err.Error()
		if !strings.Contains(msg, "providers.gptload.models") {
			t.Errorf("错误应含 key path providers.gptload.models: %v", err)
		}
		// 错误不得回显密钥值。
		if strings.Contains(msg, "sk-live-secret") {
			t.Errorf("错误泄漏了密钥值: %v", err)
		}
	}
}

func TestCommandCodeProvidersAcceptsObjectModels(t *testing.T) {
	d, _ := Get("command-code-remote")
	rendered, err := RenderConfigs(d, AuthMaterial{BaseURL: commandCodeBaseURL})
	if err != nil {
		t.Fatalf("RenderConfigs: %v", err)
	}
	providers, ok := rendered["providers.json"]
	if !ok {
		t.Fatal("缺少 providers.json")
	}
	if !strings.Contains(string(providers), `"deepseek-flash"`) {
		t.Errorf("providers.json 应含 deepseek-flash: %s", providers)
	}
	// 探针只认模型行 gptload/deepseek-flash：command-code 1.93.2 的
	// --list-models 不输出 "GPTLoad gateway"（见 driver 注释），旧断言会把
	// 每次建会话都挡在探针处。
	got := strings.Join(d.Probe.ExpectAll, "|")
	if !strings.Contains(got, "gptload/deepseek-flash") {
		t.Errorf("command-code Probe.ExpectAll = %v", d.Probe.ExpectAll)
	}
	if strings.Contains(got, "GPTLoad gateway") {
		t.Errorf("command-code Probe.ExpectAll 含已不存在的期望 %q：%v", "GPTLoad gateway", d.Probe.ExpectAll)
	}
	if len(d.Probe.Argv) == 0 || !strings.Contains(strings.Join(d.Probe.Argv, " "), "--list-models") {
		t.Errorf("command-code Probe.Argv = %v，期望包含 --list-models", d.Probe.Argv)
	}
}

func TestCommandCodeConfigModel(t *testing.T) {
	d, _ := Get("command-code-remote")
	rendered, err := RenderConfigs(d, AuthMaterial{BaseURL: commandCodeBaseURL})
	if err != nil {
		t.Fatalf("RenderConfigs: %v", err)
	}
	if _, ok := rendered["config.json"]; !ok {
		t.Fatal("缺少 config.json")
	}
	if err := validateCommandCodeConfig([]byte(`{"model":"gptload/other"}`)); err == nil {
		t.Fatal("错误 model 应被拒绝")
	}
}

func TestPiModelsSchemaIsArray(t *testing.T) {
	ok := []byte(`{"providers":{"gptload":{"models":[{"id":"deepseek-flash"}],"headers":{"x-opencode-session":"x"}}}}`)
	if err := validatePiModels(ok); err != nil {
		t.Fatalf("对象式 models 在 pi schema 下应被拒绝: %v", err)
	}
	bad := []byte(`{"providers":{"gptload":{"models":{"deepseek-flash":{}},"headers":{"x-opencode-session":"x"}}}}`)
	if err := validatePiModels(bad); err == nil {
		t.Fatal("pi 的数组式 schema 不应接受对象式 models")
	}
}

func TestCodexConfigValidation(t *testing.T) {
	d, ok := Get("codex-remote")
	if !ok {
		t.Fatal("codex-remote 未登记")
	}
	if _, err := RenderConfigs(d, AuthMaterial{BaseURL: "https://gptload.stickland.top/v1"}); err != nil {
		t.Fatalf("codex RenderConfigs: %v", err)
	}
	bad := []byte("model_provider = \"gptload\"\nmodel = \"deepseek-flash\"\n")
	if err := validateCodexConfig(bad); err == nil {
		t.Fatal("缺 base_url/wire_api/env_key/http_headers 应被拒绝")
	}
}

func TestAntigravitySettingsGateway(t *testing.T) {
	d, ok := Get("antigravity-remote")
	if !ok {
		t.Fatal("antigravity-remote 未登记")
	}
	if _, err := RenderConfigs(d, AuthMaterial{}); err != nil {
		t.Fatalf("antigravity RenderConfigs: %v", err)
	}
	if err := validateAntigravitySettings([]byte(`{"auth":{"type":"oauth"}}`)); err == nil {
		t.Fatal("非 gateway auth.type 应被拒绝")
	}
}
