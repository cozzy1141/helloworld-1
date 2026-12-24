// Package execcap 是执行端能力声明与派发匹配的共享契约（叶子包，无内部依赖）。
//
// 跨平台口径：Linux / Windows / macOS（及未来平台）走同一份能力集契约，
// 匹配只看能力集字段，不按 OS 特判、更不假设「非 Windows 即 POSIX」。
// 声明有两条通道，语义一致：
//   - 执行端自报：/v1/health 的 os/arch/shell/path_style/process_model/
//     signals/service_manager/env_type（client.Health）；
//   - 注册声明：executor policy / backends.json 的 capabilities
//     （client.Backend.Capabilities），自报缺失时兜底。
//
// 同一 Capability 结构也用作任务需求（preflight.Options.Require /
// router.Request.Require，或 BRIDGE_REQUIRE_* 环境变量）。
//
// 兼容口径：字段为空 = unknown。旧执行端不报（或只报 os）时不因未知被拒，
// 也不从 OS 推导 shell/路径/信号等默认值——只有「已知且不匹配」才拒绝。
// 完整声明由执行端自己给出（见 Local），控制面不替它猜。
package execcap

import (
	"fmt"
	"os"
	"runtime"
	"sort"
	"strings"
)

// Capability 是一台执行端的能力声明，或一个任务的能力需求（字段为空=不要求）。
// Signals 在声明里是「支持的信号集」，在需求里是「必须支持的信号子集」。
type Capability struct {
	OS             string   `json:"os,omitempty"`              // linux | windows | darwin | …（GOOS 拼写）
	Arch           string   `json:"arch,omitempty"`            // amd64 | arm64 | …（GOARCH 拼写）
	Shell          string   `json:"shell,omitempty"`           // posix | sh | bash | zsh | fish | powershell | cmd
	PathStyle      string   `json:"path_style,omitempty"`      // posix | windows
	ProcessModel   string   `json:"process_model,omitempty"`   // posix-process-group | job-object | single
	Signals        []string `json:"signals,omitempty"`         // term/kill/int/hup/usr1… 或 ctrl-c/ctrl-break
	ServiceManager string   `json:"service_manager,omitempty"` // systemd | launchd | scm | none
	EnvType        string   `json:"env_type,omitempty"`        // container | leased | resident | vm | host
}

// Empty 报告声明/需求是否全空（全 unknown / 无要求）。
func (c Capability) Empty() bool {
	n := c.Normalize()
	return n.OS == "" && n.Arch == "" && n.Shell == "" && n.PathStyle == "" &&
		n.ProcessModel == "" && len(n.Signals) == 0 &&
		n.ServiceManager == "" && n.EnvType == ""
}

// Normalize 归一化拼写别名（win32→windows、x86_64→amd64、pwsh→powershell、
// SIGTERM→term 等）；unknown/空统一为空。不做任何跨字段推导。
func (c Capability) Normalize() Capability {
	return Capability{
		OS:             normOS(c.OS),
		Arch:           normArch(c.Arch),
		Shell:          normShell(c.Shell),
		PathStyle:      normPathStyle(c.PathStyle),
		ProcessModel:   normEnum(c.ProcessModel, map[string]string{"process-group": "posix-process-group", "posix": "posix-process-group", "windows-job": "job-object", "job": "job-object"}),
		Signals:        normSignals(c.Signals),
		ServiceManager: normEnum(c.ServiceManager, map[string]string{"windows-service": "scm", "service-control-manager": "scm"}),
		EnvType:        normEnum(c.EnvType, map[string]string{"lease": "leased", "docker": "container", "bare-metal": "host"}),
	}
}

func normEnum(s string, alias map[string]string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "unknown" {
		return ""
	}
	if v, ok := alias[s]; ok {
		return v
	}
	return s
}

func normOS(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	switch {
	case s == "" || s == "unknown":
		return ""
	case s == "win32" || strings.HasPrefix(s, "windows_") || strings.HasPrefix(s, "windows/"):
		return "windows"
	case s == "macos" || s == "mac":
		return "darwin"
	}
	if i := strings.IndexAny(s, "_/"); i > 0 { // "linux_amd64" 只取 OS 段
		s = s[:i]
	}
	return s
}

func normArch(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "unknown":
		return ""
	case "x86_64", "x64":
		return "amd64"
	case "aarch64":
		return "arm64"
	default:
		return strings.ToLower(strings.TrimSpace(s))
	}
}

func normShell(s string) string {
	s = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(s)), ".exe")
	if i := strings.LastIndexAny(s, `/\`); i >= 0 { // /bin/bash 一类取基名
		s = strings.TrimSuffix(s[i+1:], ".exe")
	}
	switch s {
	case "", "unknown":
		return ""
	case "pwsh":
		return "powershell"
	case "unix":
		return "posix"
	}
	return s
}

func normPathStyle(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", "unknown":
		return ""
	case "unix":
		return "posix"
	case "win32":
		return "windows"
	default:
		return strings.ToLower(strings.TrimSpace(s))
	}
}

func normSignals(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		s = strings.ToLower(strings.TrimSpace(s))
		s = strings.TrimPrefix(s, "sig")
		s = strings.ReplaceAll(s, "_", "-")
		if s == "" || s == "unknown" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

// Merge 合并注册声明与执行端自报：自报（reported）逐字段优先，
// 声明（declared）只补自报缺失的字段。
func Merge(declared, reported Capability) Capability {
	d, r := declared.Normalize(), reported.Normalize()
	if r.OS == "" {
		r.OS = d.OS
	}
	if r.Arch == "" {
		r.Arch = d.Arch
	}
	if r.Shell == "" {
		r.Shell = d.Shell
	}
	if r.PathStyle == "" {
		r.PathStyle = d.PathStyle
	}
	if r.ProcessModel == "" {
		r.ProcessModel = d.ProcessModel
	}
	if len(r.Signals) == 0 {
		r.Signals = d.Signals
	}
	if r.ServiceManager == "" {
		r.ServiceManager = d.ServiceManager
	}
	if r.EnvType == "" {
		r.EnvType = d.EnvType
	}
	return r
}

// Local 返回本进程所在机器的完整声明，供执行端注册/health 自报使用。
// 这是执行端对自己的显式声明（按自身 GOOS 查表），不是控制面对未知端的
// 默认假设：没报的端仍是 unknown。EnvType 无法自知，取 BRIDGE_ENV_TYPE
// （注册时由部署形态注入），未设为空；ServiceManager 只报可探测的事实。
func Local() Capability {
	c := Capability{OS: runtime.GOOS, Arch: runtime.GOARCH, EnvType: os.Getenv("BRIDGE_ENV_TYPE")}
	switch runtime.GOOS {
	case "windows":
		c.Shell, c.PathStyle = "powershell", "windows"
		c.ProcessModel = "job-object"
		c.Signals = []string{"ctrl-break", "ctrl-c"}
		c.ServiceManager = "scm"
	case "darwin":
		c.Shell, c.PathStyle = shellFromEnv(), "posix"
		c.ProcessModel = "posix-process-group"
		c.Signals = posixSignals()
		c.ServiceManager = "launchd"
	case "linux":
		c.Shell, c.PathStyle = shellFromEnv(), "posix"
		c.ProcessModel = "posix-process-group"
		c.Signals = posixSignals()
		if _, err := os.Stat("/run/systemd/system"); err == nil {
			c.ServiceManager = "systemd"
		} else {
			c.ServiceManager = "none"
		}
	default:
		// 未知平台只报 os/arch，其余 unknown，不猜 POSIX。
	}
	return c.Normalize()
}

func shellFromEnv() string {
	if s := normShell(os.Getenv("SHELL")); s != "" {
		return s
	}
	return "posix"
}

func posixSignals() []string {
	return []string{"hup", "int", "kill", "term", "usr1", "usr2"}
}

var (
	knownShells          = map[string]bool{"posix": true, "sh": true, "bash": true, "zsh": true, "fish": true, "powershell": true, "cmd": true}
	knownProcessModels   = map[string]bool{"posix-process-group": true, "job-object": true, "single": true}
	knownServiceManagers = map[string]bool{"systemd": true, "launchd": true, "scm": true, "none": true}
	knownEnvTypes        = map[string]bool{"container": true, "leased": true, "resident": true, "vm": true, "host": true}
)

// Validate 校验一份注册声明的取值域。os/arch/signals 开放（前向兼容），
// 其余是封闭枚举，写错必须在注册时报错而不是静默不匹配。
func (c Capability) Validate() error {
	n := c.Normalize()
	if n.Shell != "" && !knownShells[n.Shell] {
		return fmt.Errorf("capabilities.shell %q 不支持（posix/sh/bash/zsh/fish/powershell/cmd）", c.Shell)
	}
	if n.PathStyle != "" && n.PathStyle != "posix" && n.PathStyle != "windows" {
		return fmt.Errorf("capabilities.path_style %q 不支持（posix/windows）", c.PathStyle)
	}
	if n.ProcessModel != "" && !knownProcessModels[n.ProcessModel] {
		return fmt.Errorf("capabilities.process_model %q 不支持（posix-process-group/job-object/single）", c.ProcessModel)
	}
	if n.ServiceManager != "" && !knownServiceManagers[n.ServiceManager] {
		return fmt.Errorf("capabilities.service_manager %q 不支持（systemd/launchd/scm/none）", c.ServiceManager)
	}
	if n.EnvType != "" && !knownEnvTypes[n.EnvType] {
		return fmt.Errorf("capabilities.env_type %q 不支持（container/leased/resident/vm/host）", c.EnvType)
	}
	return nil
}

func shellFamily(s string) string {
	switch s {
	case "posix", "sh", "bash", "zsh", "fish":
		return "posix"
	case "powershell", "cmd":
		return "windows"
	}
	return s
}

// shellMatches：同族才可能匹配；需求写 posix 表示任一 POSIX shell 均可，
// 声明写 posix（未细报）对 bash 等具体需求按 unknown 兼容放行，
// 具体对具体则必须相等（bash 需求不落只报 sh 的端）。
func shellMatches(capShell, reqShell string) bool {
	if shellFamily(capShell) != shellFamily(reqShell) {
		return false
	}
	return reqShell == "posix" || capShell == "posix" || capShell == reqShell
}

// Match 判断执行端声明 cap 是否满足任务需求 req，纯按能力集逐字段比较，
// 不按 OS 特判。需求为空=不要求；声明为空（unknown，含旧端不报）=兼容
// 放行；已知且不匹配才拒绝，reason 说明是哪一维。
func Match(cap, req Capability) (bool, string) {
	c, r := cap.Normalize(), req.Normalize()
	scalars := []struct{ name, capVal, reqVal string }{
		{"os", c.OS, r.OS},
		{"arch", c.Arch, r.Arch},
		{"path_style", c.PathStyle, r.PathStyle},
		{"process_model", c.ProcessModel, r.ProcessModel},
		{"service_manager", c.ServiceManager, r.ServiceManager},
		{"env_type", c.EnvType, r.EnvType},
	}
	for _, f := range scalars {
		if f.reqVal != "" && f.capVal != "" && f.capVal != f.reqVal {
			return false, fmt.Sprintf("capability %s=%s 不满足需求 %s=%s", f.name, f.capVal, f.name, f.reqVal)
		}
	}
	if r.Shell != "" && c.Shell != "" && !shellMatches(c.Shell, r.Shell) {
		return false, fmt.Sprintf("capability shell=%s 不满足需求 shell=%s", c.Shell, r.Shell)
	}
	if len(r.Signals) > 0 && len(c.Signals) > 0 {
		have := make(map[string]bool, len(c.Signals))
		for _, s := range c.Signals {
			have[s] = true
		}
		for _, s := range r.Signals {
			if !have[s] {
				return false, fmt.Sprintf("capability signals=%v 缺需求信号 %s", c.Signals, s)
			}
		}
	}
	return true, ""
}

// 派发侧需求的环境变量通道（与 BRIDGE_LANE 同为派发声明）：调用方未显式
// 传 Require 时，preflight/router 读这组变量，未设则无要求、行为不变。
const (
	EnvRequireOS             = "BRIDGE_REQUIRE_OS"
	EnvRequireArch           = "BRIDGE_REQUIRE_ARCH"
	EnvRequireShell          = "BRIDGE_REQUIRE_SHELL"
	EnvRequirePathStyle      = "BRIDGE_REQUIRE_PATH_STYLE"
	EnvRequireProcessModel   = "BRIDGE_REQUIRE_PROCESS_MODEL"
	EnvRequireSignals        = "BRIDGE_REQUIRE_SIGNALS" // 逗号分隔，如 term,usr1
	EnvRequireServiceManager = "BRIDGE_REQUIRE_SERVICE_MANAGER"
	EnvRequireEnvType        = "BRIDGE_REQUIRE_ENV_TYPE"
)

// RequirementFromEnv 从环境变量读任务需求；getenv 为 nil 时用 os.Getenv。
func RequirementFromEnv(getenv func(string) string) Capability {
	if getenv == nil {
		getenv = os.Getenv
	}
	var signals []string
	if v := strings.TrimSpace(getenv(EnvRequireSignals)); v != "" {
		signals = strings.Split(v, ",")
	}
	return Capability{
		OS:             getenv(EnvRequireOS),
		Arch:           getenv(EnvRequireArch),
		Shell:          getenv(EnvRequireShell),
		PathStyle:      getenv(EnvRequirePathStyle),
		ProcessModel:   getenv(EnvRequireProcessModel),
		Signals:        signals,
		ServiceManager: getenv(EnvRequireServiceManager),
		EnvType:        getenv(EnvRequireEnvType),
	}.Normalize()
}

// ResolveRequirement：显式需求优先，全空时回落环境变量通道。
func ResolveRequirement(explicit Capability) Capability {
	if !explicit.Empty() {
		return explicit.Normalize()
	}
	return RequirementFromEnv(nil)
}
