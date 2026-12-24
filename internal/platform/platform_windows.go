//go:build windows

package platform

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/windows"
)

const executableSuffix = ".exe"

// Windows 宿主侧无 WSL/container 概念（WSL 是 Linux 侧的 EnvWSL）。
func detectEnvKind() EnvKind { return EnvNative }

// defaultShell 是 cmd.exe：.cmd/.bat 包装器与既有 server/command_windows
// 语义一致。需要 PowerShell 的调用方显式用 PowerShell()。
func defaultShell() Shell {
	path := "cmd.exe"
	if p, err := exec.LookPath("cmd.exe"); err == nil {
		path = p
	}
	return Shell{Name: "cmd.exe", Path: path, kind: shellCmd}
}

func powerShell() (Shell, error) {
	for _, name := range []string{"powershell.exe", "pwsh.exe"} {
		if p, err := exec.LookPath(name); err == nil {
			return Shell{Name: name, Path: p, kind: shellPowerShell}, nil
		}
	}
	return Shell{}, ErrUnsupported
}

func dataDir(_, config string) string {
	if local := os.Getenv("LOCALAPPDATA"); local != "" {
		return local
	}
	return config // %APPDATA% 兜底
}

// Windows 无 Hup/Quit/Usr1/Usr2 真信号；Term/Int/Kill 已在通用层映射。
func unixSignal(Signal) (os.Signal, error) { return nil, ErrUnsupportedSignal }

// windowsService 以 sc.exe 管理 Windows 服务。name 是服务名（非显示名）。
// 注意：sc start/stop 通常需要管理员权限，权限不足时 sc.exe 非零退出，
// 错误原文透传，调用方据此提示提权，本层不自行提权。
type windowsService struct{ sc string }

func newServiceManager() ServiceManager {
	p, err := exec.LookPath("sc.exe")
	if err != nil {
		return windowsService{}
	}
	return windowsService{sc: p}
}

func (s windowsService) Kind() string    { return "windows-service" }
func (s windowsService) Available() bool { return s.sc != "" }

func (s windowsService) Status(ctx context.Context, name string) (ServiceState, error) {
	if !s.Available() {
		return ServiceUnknown, ErrUnsupported
	}
	out, err := runArgv(ctx, []string{s.sc, "query", name})
	if err != nil {
		return ServiceUnknown, err
	}
	if strings.Contains(out, "RUNNING") {
		return ServiceRunning, nil
	}
	if strings.Contains(out, "STOPPED") {
		return ServiceStopped, nil
	}
	return ServiceUnknown, nil
}

func (s windowsService) Start(ctx context.Context, name string) error {
	return s.do(ctx, "start", name)
}
func (s windowsService) Stop(ctx context.Context, name string) error {
	return s.do(ctx, "stop", name)
}

func (s windowsService) Restart(ctx context.Context, name string) error {
	if err := s.Stop(ctx, name); err != nil {
		return err
	}
	return s.Start(ctx, name)
}

func (s windowsService) do(ctx context.Context, action, name string) error {
	if !s.Available() {
		return ErrUnsupported
	}
	_, err := runArgv(ctx, []string{s.sc, action, name})
	return err
}

// --- 进程（语义对齐 procutil：新进程组 + taskkill /T 进程树终止；
// Job Object 的 KILL_ON_JOB_CLOSE 仍在 procutil，迁移合并时并入此处）---

func applyChildAttrs(cmd *exec.Cmd, interactive bool) {
	attr := &syscall.SysProcAttr{}
	if !interactive {
		attr.CreationFlags = syscall.CREATE_NEW_PROCESS_GROUP
	}
	if cmd.SysProcAttr != nil && cmd.SysProcAttr.CmdLine != "" {
		attr.CmdLine = cmd.SysProcAttr.CmdLine // 保留 .cmd/.bat 包装的原始命令行
	}
	cmd.SysProcAttr = attr
}

func signalProcess(pid int, sig syscall.Signal, group bool) error {
	if !group {
		proc, err := os.FindProcess(pid)
		if err != nil {
			return err
		}
		return proc.Kill()
	}
	// 整树终止；Term/Int 先试 Ctrl-Break 给进程 flush 机会，失败退化 taskkill。
	if sig == syscall.SIGTERM || sig == syscall.SIGINT {
		if err := windows.GenerateConsoleCtrlEvent(windows.CTRL_BREAK_EVENT, uint32(pid)); err == nil {
			return nil
		}
	}
	return exec.Command("taskkill", "/PID", strconv.Itoa(pid), "/T", "/F").Run()
}

func alive(pid int) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == 259 // STILL_ACTIVE
}
