// Package platform 是 bridge 的平台抽象层：把 OS/arch、shell、路径、
// 进程、信号、服务管理、环境类型收敛到一个统一接口后面，平台差异只
// 允许出现在 platform_linux.go / platform_darwin.go / platform_windows.go
// 三个 build-tag 隔离文件里。
//
// 规格见同目录 README.md。调用方（capability/routing/serve 等）只依赖
// 本包的接口与值类型，不得再直接散用 runtime.GOOS / syscall 信号常量 /
// 硬编码 shell 名；存量散点按 README 的迁移表逐步收编，本包不反向依赖
// 任何调用方。进程语义与 internal/procutil 对齐（Unix 进程组、Windows
// 新进程组+进程树终止）；procutil 现为 !windows 实现且用了 Linux 专有的
// Pdeathsig，darwin 下无法编译，故本包自带三平台实现，procutil 后续应
// 改为委托本包（见 README 迁移表），届时只剩一份实现。
package platform

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
)

// OS 是归一化后的操作系统标识，取值与 runtime.GOOS 一致。
type OS string

const (
	OSLinux   OS = "linux"
	OSDarwin  OS = "darwin"
	OSWindows OS = "windows"
	OSUnknown OS = "unknown"
)

// Arch 是归一化后的 CPU 架构标识，取值与 runtime.GOARCH 一致。
type Arch string

const (
	ArchAMD64   Arch = "amd64"
	ArchARM64   Arch = "arm64"
	ArchUnknown Arch = "unknown"
)

// EnvKind 描述进程实际运行的环境类型（同一 OS 下的部署形态差异）。
type EnvKind string

const (
	EnvNative    EnvKind = "native"    // 裸机/普通桌面或服务器
	EnvContainer EnvKind = "container" // Docker/Podman/Kubernetes 等容器
	EnvWSL       EnvKind = "wsl"       // Windows Subsystem for Linux（Linux 侧）
	EnvUnknown   EnvKind = "unknown"
)

// Info 是当前平台的静态描述，可直接序列化上报（如 executor telemetry）。
type Info struct {
	OS   OS      `json:"os"`
	Arch Arch    `json:"arch"`
	Env  EnvKind `json:"env"`
}

// NormalizeOS 把外部来源的 OS 写法（uname、Node process.platform、
// 资产名等）归一化为 OS；无法识别时返回 OSUnknown，绝不猜测。
func NormalizeOS(s string) OS {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "linux":
		return OSLinux
	case "darwin", "macos", "mac", "osx":
		return OSDarwin
	case "windows", "win32", "win":
		return OSWindows
	default:
		return OSUnknown
	}
}

// NormalizeArch 把外部来源的架构写法归一化为 Arch。
func NormalizeArch(s string) Arch {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "amd64", "x86_64", "x64":
		return ArchAMD64
	case "arm64", "aarch64":
		return ArchARM64
	default:
		return ArchUnknown
	}
}

// Shell 描述执行一段命令字符串时应使用的 shell。
// 契约：Args(script) 返回的 argv 可直接 exec，且 script 原样作为单个
// 参数传递（不做二次转义）；调用方不得自行拼接 shell 命令行。
type Shell struct {
	Name string // "sh" | "cmd.exe" | "powershell.exe"
	Path string // 可执行文件路径（LookPath 结果或约定路径）
	kind shellKind
}

type shellKind int

const (
	shellPOSIX shellKind = iota
	shellCmd
	shellPowerShell
)

// Args 返回以该 shell 执行 script 的完整 argv（含 shell 本身）。
func (s Shell) Args(script string) []string {
	switch s.kind {
	case shellCmd:
		return []string{s.Path, "/d", "/s", "/c", script}
	case shellPowerShell:
		return []string{s.Path, "-NoProfile", "-NonInteractive", "-Command", script}
	default:
		return []string{s.Path, "-c", script}
	}
}

// Command 构造以该 shell 执行 script 的 *exec.Cmd（尚未启动）。
func (s Shell) Command(script string) *exec.Cmd {
	argv := s.Args(script)
	return exec.Command(argv[0], argv[1:]...)
}

// Paths 是当前平台的约定目录。契约：字段均为绝对路径；Home/Temp 必非空，
// Config/Cache/Data 在无法确定时为空字符串（调用方必须处理空值，
// 不得回退到相对路径）。目录不保证已存在，创建是调用方的事。
type Paths struct {
	Home   string
	Config string
	Cache  string
	Data   string
	Temp   string
	// ExecutableSuffix 是可执行文件后缀（Windows ".exe"，其余 ""）。
	ExecutableSuffix string
	// PathListSeparator 是 PATH 类列表的分隔符（Windows ';'，其余 ':'）。
	PathListSeparator rune
}

// ExecutableName 给无后缀的程序名补上平台后缀（已有后缀时原样返回）。
func (p Paths) ExecutableName(name string) string {
	if p.ExecutableSuffix == "" || strings.HasSuffix(strings.ToLower(name), p.ExecutableSuffix) {
		return name
	}
	return name + p.ExecutableSuffix
}

// Signal 是与平台无关的信号语义。契约：Term/Int/Kill 在三平台都可用
// （Windows 上 Term/Int 映射为控制台中断/进程终止，见 README）；
// Hup/Quit/Usr1/Usr2 仅 Unix 有真信号，Windows 上 OS() 返回
// ErrUnsupportedSignal，调用方不得假设其存在。
type Signal int

const (
	SignalTerm Signal = iota
	SignalInt
	SignalKill
	SignalHup
	SignalQuit
	SignalUsr1
	SignalUsr2
)

func (s Signal) String() string {
	switch s {
	case SignalTerm:
		return "TERM"
	case SignalInt:
		return "INT"
	case SignalKill:
		return "KILL"
	case SignalHup:
		return "HUP"
	case SignalQuit:
		return "QUIT"
	case SignalUsr1:
		return "USR1"
	case SignalUsr2:
		return "USR2"
	default:
		return fmt.Sprintf("Signal(%d)", int(s))
	}
}

// ErrUnsupportedSignal 表示该信号语义在当前平台不存在。
var ErrUnsupportedSignal = errors.New("platform: signal not supported on this OS")

// ErrUnsupported 表示该能力在当前平台/环境不可用（如无 systemd 的容器
// 里调用服务管理）。调用方应以 errors.Is 判断并降级，不得当作致命错误
// 盲目重试。
var ErrUnsupported = errors.New("platform: operation not supported in this environment")

// OS 把语义信号映射为当前平台的 os.Signal。
func (s Signal) OS() (os.Signal, error) {
	switch s {
	case SignalTerm:
		return syscall.SIGTERM, nil
	case SignalInt:
		return os.Interrupt, nil
	case SignalKill:
		return os.Kill, nil
	default:
		return unixSignal(s) // 平台文件实现；Windows 返回 ErrUnsupportedSignal
	}
}

// Notify 把进程应优雅退出的信号（Int/Term，Unix 另加 Hup）转发到 ch。
// 返回 stop 函数，语义同 signal.Stop。ch 必须有缓冲（建议 1）。
func Notify(ch chan<- os.Signal) (stop func()) {
	sigs := []os.Signal{os.Interrupt, syscall.SIGTERM}
	if hup, err := SignalHup.OS(); err == nil {
		sigs = append(sigs, hup)
	}
	signal.Notify(ch, sigs...)
	return func() { signal.Stop(ch) }
}

// ProcessManager 是进程生命周期语义。实现与 internal/procutil 语义对齐
// （Unix 进程组，Linux 另加 Pdeathsig；Windows 新进程组+进程树终止）：
//   - ApplyChildAttrs 必须在 cmd.Start 前调用；interactive 表示子进程
//     直连控制终端（此时不得新开进程组，理由见 procutil）。
//   - Signal 的 group=true 表示整组/整树，false 表示单个进程；
//     pid<=1 一律报错（防误杀 init/自身组）。
//   - Alive 只作存活探活，不得用作安全判断（pid 可复用）。
type ProcessManager interface {
	ApplyChildAttrs(cmd *exec.Cmd, interactive bool)
	Signal(pid int, sig Signal, group bool) error
	Alive(pid int) bool
	IsTerminal(f *os.File) bool
}

type processManager struct{}

func (processManager) ApplyChildAttrs(cmd *exec.Cmd, interactive bool) {
	applyChildAttrs(cmd, interactive)
}

func (processManager) Signal(pid int, sig Signal, group bool) error {
	osSig, err := sig.OS()
	if err != nil {
		return err
	}
	sysSig, ok := osSig.(syscall.Signal)
	if !ok {
		return fmt.Errorf("%w: %s", ErrUnsupportedSignal, sig)
	}
	if pid <= 1 {
		return syscall.EINVAL
	}
	return signalProcess(pid, sysSig, group)
}

func (processManager) Alive(pid int) bool { return pid > 0 && alive(pid) }

func (processManager) IsTerminal(f *os.File) bool {
	if f == nil {
		return false
	}
	st, err := f.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

// ServiceState 是服务运行状态的归一化取值。
type ServiceState string

const (
	ServiceRunning ServiceState = "running"
	ServiceStopped ServiceState = "stopped"
	ServiceUnknown ServiceState = "unknown"
)

// ServiceManager 管理操作系统级服务（systemd / launchd / Windows 服务）。
// 契约：Kind 报告后端类型；Available 为 false 时其余方法返回
// ErrUnsupported。name 是平台原生服务名（systemd unit / launchd label /
// Windows 服务名），本层不做命名翻译。所有方法必须尊重 ctx 取消。
type ServiceManager interface {
	Kind() string // "systemd" | "launchd" | "windows-service" | "none"
	Available() bool
	Status(ctx context.Context, name string) (ServiceState, error)
	Start(ctx context.Context, name string) error
	Stop(ctx context.Context, name string) error
	Restart(ctx context.Context, name string) error
}

// Platform 是平台抽象的统一入口。实现由 build tag 在编译期选定，
// 运行时无分支：Current() 返回的即当前平台实现。
type Platform interface {
	Info() Info
	// Shell 返回执行命令字符串的默认 shell（Unix: sh；Windows: cmd.exe）。
	Shell() Shell
	// PowerShell 仅 Windows 返回可用 shell，其余平台返回 ErrUnsupported。
	PowerShell() (Shell, error)
	Paths() Paths
	Process() ProcessManager
	Service() ServiceManager
}

type current struct {
	info  Info
	paths Paths
	svc   ServiceManager
}

// Current 返回当前平台的 Platform 实现。Info/Paths 在首次调用时探测
// 并缓存；探测失败的字段按 Paths 契约留空，不 panic。
func Current() Platform {
	return &current{
		info:  Info{OS: NormalizeOS(runtime.GOOS), Arch: NormalizeArch(runtime.GOARCH), Env: detectEnvKind()},
		paths: detectPaths(),
		svc:   newServiceManager(),
	}
}

func (c *current) Info() Info                 { return c.info }
func (c *current) Shell() Shell               { return defaultShell() }
func (c *current) PowerShell() (Shell, error) { return powerShell() }
func (c *current) Paths() Paths               { return c.paths }
func (c *current) Process() ProcessManager    { return processManager{} }
func (c *current) Service() ServiceManager    { return c.svc }

func detectPaths() Paths {
	home, _ := os.UserHomeDir()
	config, _ := os.UserConfigDir()
	cache, _ := os.UserCacheDir()
	return Paths{
		Home:              home,
		Config:            config,
		Cache:             cache,
		Data:              dataDir(home, config),
		Temp:              os.TempDir(),
		ExecutableSuffix:  executableSuffix,
		PathListSeparator: os.PathListSeparator,
	}
}

// classifyLinuxEnv 是 Linux 环境分类的纯函数（可测）：WSL 优先于容器
// 判断（WSL 内跑容器时 osrelease 仍带 microsoft 标记，此时按 WSL 报，
// 因为路径/服务语义以宿主 Windows 互操作为准）。
func classifyLinuxEnv(osRelease string, inContainer bool) EnvKind {
	lower := strings.ToLower(osRelease)
	if strings.Contains(lower, "microsoft") || strings.Contains(lower, "wsl") {
		return EnvWSL
	}
	if inContainer {
		return EnvContainer
	}
	return EnvNative
}

// runArgv 执行服务管理命令并返回合并输出；非零退出以 error 返回，
// 输出原文附在错误里便于诊断（服务名等非敏感信息）。
func runArgv(ctx context.Context, argv []string) (string, error) {
	out, err := exec.CommandContext(ctx, argv[0], argv[1:]...).CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("platform: %s: %w: %s", strings.Join(argv, " "), err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

// joinIfBase 在 base 非空时拼接子路径，否则返回空（守 Paths 空值契约）。
func joinIfBase(base string, elem ...string) string {
	if base == "" {
		return ""
	}
	return filepath.Join(append([]string{base}, elem...)...)
}
