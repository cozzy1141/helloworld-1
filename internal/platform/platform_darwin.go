//go:build darwin

package platform

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
)

const executableSuffix = ""

func detectEnvKind() EnvKind { return EnvNative }

// defaultShell 固定 /bin/sh（POSIX 语义），不用 $SHELL（默认 zsh）：
// 命令字符串语义必须可预期，交互 shell 偏好不属于本层。
func defaultShell() Shell {
	path := "/bin/sh"
	if p, err := exec.LookPath("sh"); err == nil {
		path = p
	}
	return Shell{Name: "sh", Path: path, kind: shellPOSIX}
}

func powerShell() (Shell, error) { return Shell{}, ErrUnsupported }

func dataDir(home, _ string) string {
	return joinIfBase(home, "Library", "Application Support")
}

func unixSignal(s Signal) (os.Signal, error) {
	switch s {
	case SignalHup:
		return syscall.SIGHUP, nil
	case SignalQuit:
		return syscall.SIGQUIT, nil
	case SignalUsr1:
		return syscall.SIGUSR1, nil
	case SignalUsr2:
		return syscall.SIGUSR2, nil
	default:
		return nil, ErrUnsupportedSignal
	}
}

// launchdService 以 launchctl 管理当前用户的 LaunchAgent（gui/<uid>
// 域）。name 是 launchd label。骨架实现：Status 用 `launchctl print`
// 的退出码与 "state = running" 行判定；Start/Stop 用 kickstart/kill。
type launchdService struct{ launchctl string }

func newServiceManager() ServiceManager {
	p, err := exec.LookPath("launchctl")
	if err != nil {
		return launchdService{}
	}
	return launchdService{launchctl: p}
}

func (s launchdService) Kind() string    { return "launchd" }
func (s launchdService) Available() bool { return s.launchctl != "" }

func (s launchdService) target(name string) string {
	return fmt.Sprintf("gui/%d/%s", os.Getuid(), name)
}

func (s launchdService) Status(ctx context.Context, name string) (ServiceState, error) {
	if !s.Available() {
		return ServiceUnknown, ErrUnsupported
	}
	out, err := runArgv(ctx, []string{s.launchctl, "print", s.target(name)})
	if err != nil {
		// print 对未加载的 label 非零退出：视为 stopped 而非错误。
		return ServiceStopped, nil
	}
	if strings.Contains(out, "state = running") {
		return ServiceRunning, nil
	}
	return ServiceStopped, nil
}

func (s launchdService) Start(ctx context.Context, name string) error {
	if !s.Available() {
		return ErrUnsupported
	}
	_, err := runArgv(ctx, []string{s.launchctl, "kickstart", s.target(name)})
	return err
}

func (s launchdService) Stop(ctx context.Context, name string) error {
	if !s.Available() {
		return ErrUnsupported
	}
	_, err := runArgv(ctx, []string{s.launchctl, "kill", "TERM", s.target(name)})
	return err
}

func (s launchdService) Restart(ctx context.Context, name string) error {
	if !s.Available() {
		return ErrUnsupported
	}
	_, err := runArgv(ctx, []string{s.launchctl, "kickstart", "-k", s.target(name)})
	return err
}

// --- 进程（进程组；darwin 无 Pdeathsig，父进程死亡不自动带走子进程，
// 调用方需靠 Signal(group) 回收——与 Linux 的差异在此明示）---

func applyChildAttrs(cmd *exec.Cmd, interactive bool) {
	if interactive {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func signalProcess(pid int, sig syscall.Signal, group bool) error {
	if group {
		return syscall.Kill(-pid, sig)
	}
	return syscall.Kill(pid, sig)
}

func alive(pid int) bool {
	err := syscall.Kill(pid, 0)
	return err == nil || err == syscall.EPERM
}
