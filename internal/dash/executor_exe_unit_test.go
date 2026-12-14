package dash

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// exe 执行端单元（artifacts/bridge-windows-amd64.json）必须出现在 dash 的
// 执行端安装目录里，并与既有 pi/claude/codex 勾选项并列；默认 profile 不受影响。
func TestExecutorCatalogHasWindowsExeUnit(t *testing.T) {
	col, _ := newExecutorTestCollector(t)
	v := col.executorViewOf()

	var unit *execCatalogItem
	for i := range v.Catalog {
		if v.Catalog[i].Key == "artifacts/bridge-windows-amd64.json" {
			unit = &v.Catalog[i]
		}
	}
	if unit == nil {
		t.Fatal("catalog 缺少 exe 执行端单元 artifacts/bridge-windows-amd64.json")
	}
	if unit.Section != "artifacts" || unit.Name != "bridge-exe" || !unit.Available {
		t.Fatalf("exe 单元元数据不对: %+v", unit)
	}

	var win, def *executorProfileView
	for i := range v.Profiles {
		switch v.Profiles[i].Name {
		case "windows":
			win = &v.Profiles[i]
		case "default":
			def = &v.Profiles[i]
		}
	}
	if win == nil {
		t.Fatal("内置快照缺少 windows profile")
	}
	var exeUnit *executorUnitView
	for i := range win.Artifacts {
		if win.Artifacts[i].Key == "artifacts/bridge-windows-amd64.json" {
			exeUnit = &win.Artifacts[i]
		}
	}
	if exeUnit == nil {
		t.Fatalf("windows profile 缺少 exe 单元: %+v", win.Artifacts)
	}
	if !exeUnit.Present || !exeUnit.Enabled || exeUnit.Required {
		t.Fatalf("windows profile 的 exe 单元应为默认勾选的可选单元: %+v", exeUnit)
	}
	// pi 仍是必需单元，勾选方式与其他 profile 一致。
	piOK := false
	for _, u := range win.Agents {
		if u.Key == "agents/pi.json" && u.Required && u.Enabled {
			piOK = true
		}
	}
	if !piOK {
		t.Fatalf("windows profile 的 pi 必须仍是必需单元: %+v", win.Agents)
	}
	// 零回归：catalog 单元会作为“未勾选”项展示在每个 profile 里，
	// default 里的 exe 单元必须 present=false / enabled=false（不进配置）。
	if def == nil {
		t.Fatal("缺少 default profile")
	}
	for _, u := range def.Artifacts {
		if u.Key == "artifacts/bridge-windows-amd64.json" && (u.Present || u.Enabled) {
			t.Fatalf("default profile 不应默认启用 exe 执行端单元: %+v", u)
		}
	}
}

// 仓库内随附的 exe 单元 manifest 模板必须能过 dash 的凭据/形状校验。
func TestWindowsExeUnitManifestTemplate(t *testing.T) {
	path := filepath.Join("..", "..", "deploy", "executor", "manifests", "artifacts", "bridge-windows-amd64.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := parseExecutorDoc(raw)
	if err != nil {
		t.Fatalf("manifest 解析失败: %v", err)
	}
	if err := assertNoCredentials(doc, "manifest"); err != nil {
		t.Fatalf("manifest 不得含凭据: %v", err)
	}
	for _, key := range []string{"name", "kind", "version", "description", "platform", "installer", "installer_manifest", "asset", "asset_sha256_sidecar"} {
		if strings.TrimSpace(asString(doc[key])) == "" {
			t.Fatalf("manifest 缺少 %s", key)
		}
	}
	if asString(doc["name"]) != "bridge-windows-amd64" {
		t.Fatalf("manifest name=%q", asString(doc["name"]))
	}
	if asString(doc["platform"]) != "windows/amd64" {
		t.Fatalf("manifest platform=%q", asString(doc["platform"]))
	}
}

// 保存带 windows profile 的配置后：exe 单元落盘、其余 profile 不被删掉、
// 配置文件仍然通过契约校验（version/profiles/pi/pi-acp-pkg/无凭据）。
func TestExecutorSaveKeepsWindowsExeUnit(t *testing.T) {
	col, dir := newExecutorTestCollector(t)
	h := col.Handler("admin:pass")
	body := map[string]any{
		"op":              "save",
		"default_profile": "default",
		"profiles": map[string]any{
			"windows": map[string]any{
				"description":   "win desk",
				"default_model": "pi/1.8.0",
				"agents": []any{
					map[string]any{"manifest": "agents/pi.json", "present": true, "enabled": true},
					map[string]any{"manifest": "agents/claude.json", "present": false, "enabled": false},
				},
				"artifacts": []any{
					map[string]any{"manifest": "artifacts/pi-acp-pkg.json", "present": true, "enabled": true},
					map[string]any{"manifest": "artifacts/bridge-windows-amd64.json", "present": true, "enabled": true},
				},
				"mcp":    []any{},
				"skills": []any{},
			},
		},
	}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	w := doExecutorReq(t, h, "POST", "/api/executor/config", string(raw))
	if w.Code != 200 {
		t.Fatalf("save 失败: %d %s", w.Code, w.Body.String())
	}
	saved, err := os.ReadFile(filepath.Join(dir, "executor.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	doc, err := parseExecutorDoc(saved)
	if err != nil {
		t.Fatal(err)
	}
	if err := validateExecutorDoc(doc); err != nil {
		t.Fatalf("落盘配置不再满足契约: %v", err)
	}
	profiles := asMap(doc["profiles"])
	if profiles["windows"] == nil {
		t.Fatal("windows profile 未落盘")
	}
	if profiles["agents"] == nil || profiles["default"] == nil {
		t.Fatal("未提交的既有 profile 不应被删除")
	}
	winArtifacts := entriesByKey(asMap(profiles["windows"])["artifacts"])
	entry, ok := winArtifacts["artifacts/bridge-windows-amd64.json"]
	if !ok {
		t.Fatal("exe 单元未写进 windows profile")
	}
	if b, _ := asBool(entry["enabled"]); !b {
		t.Fatalf("exe 单元应 enabled=true: %+v", entry)
	}
}

// 安装器脚本是 exe 下载/校验/自启/卸载契约的另一半：dash 的 Windows 命令
// 只导出环境变量再执行脚本，安装器必须认这些变量，且保持纯 ASCII
// （Windows PowerShell 5.1 把无 BOM UTF-8 当 ANSI）。
func TestWindowsInstallerEnvContract(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "deploy", "windows", "install-bridge.ps1"))
	if err != nil {
		t.Fatal(err)
	}
	script := string(raw)
	for _, want := range []string{
		"$env:BRIDGE_ENROLL_CODE",
		"$env:BRIDGE_ENROLL_SERVER",
		"$env:BRIDGE_ENROLL_NAME",
		"$env:BRIDGE_RELEASE_BASE",
		"$env:BRIDGE_DOWNLOAD_URL",
		"/api/device/enroll",
		"bridge.token",
		"New-ScheduledTaskTrigger -AtStartup",
	} {
		if !strings.Contains(script, want) {
			t.Fatalf("install-bridge.ps1 缺少 %q", want)
		}
	}
	for i, b := range raw {
		if b > 0x7f {
			t.Fatalf("install-bridge.ps1 必须是 ASCII（offset %d = 0x%x）", i, b)
		}
	}
	// 安装器注释里要写明 env 契约，避免和 dash 命令面板漂移。
	if !strings.Contains(script, `dash "Windows (PowerShell)" tab`) {
		t.Fatal("安装器缺少与 dash 命令一致的 env 契约说明")
	}
}
