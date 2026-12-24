//go:build linux

package platform

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"syscall"
)

const executableSuffix = ""

func detectEnvKind() EnvKind {
	release, _ := os.ReadFile("/proc/sys/kernel/osrelease")
	_, dockerErr := os.Stat("/.dockerenv")
	_, podmanErr := os.Stat("/run/.containerenv")
	inContainer := dockerErr == nil || podmanErr == nil
	if !inContainer {
		if cgroup, err := os.ReadFile("/proc/1/cgroup"); err == nil {
			s := string(cgroup)
			inContainer = strings.Contains(s, "docker") || strings.Contains(s, "kubepods") || strings.Contains(s, "containerd")
		}
	}
	return classifyLinuxEnv(string(release), inContainer)
}

// defaultShell 固定 /bin/sh（POSIX 语义），不用 $SHELL：命令字符串的
// 语义必须可预期，交互 shell 偏好不属于本层。
func defaultShell() Shell {
	path := "/bin/sh"
	if p, err := exec.LookPath("sh"); err == nil {
		path = p
	}
	return Shell{Name: "sh", Path: path, kind: shellPOSIX}
}

func powerShell() (Shell, error) { return Shell{}, ErrUnsupported }

func dataDir(home, _ string) string {
	if xdg := os.Getenv("XDG_DATA_HOME"); xdg != "" {
		return xdg
	}
	return joinIfBase(home, ".local", "share")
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

// systemdService 以 `systemctl --user` 管理用户服务（bridge 以普通
// 用户身份运行；系统级 unit 不在本层范围）。容器内通常无 systemd，
// Available()=false，调用方按 ErrUnsupported 降级。
type systemdService struct{ systemctl string }

func newServiceManager() ServiceManager {
	p, err := exec.LookPath("systemctl")
	if err != nil {
		return systemdService{}
	}
	return systemdService{systemctl: p}
}

func (s systemdService) Kind() string    { return "systemd" }
func (s systemdService) Available() bool { return s.systemctl != "" }

func (s systemdService) argv(action, name string) ([]string, error) {
	if !s.Available() {
		return nil, ErrUnsupported
	}
	return []string{s.systemctl, "--user", action, name}, nil
}

func (s systemdService) Status(ctx context.Context, name string) (ServiceState, error) {
	argv, err := s.argv("is-active", name)
	if err != nil {
		return ServiceUnknown, err
	}
	out, runErr := runArgv(ctx, argv)
	switch strings.TrimSpace(out) {
	case "active":
		return ServiceRunning, nil
	case "inactive", "failed":
		return ServiceStopped, nil
	default:
		if runErr != nil {
			return ServiceUnknown, runErr
		}
		return ServiceUnknown, nil
	}
}

func (s systemdService) Start(ctx context.Context, name string) error {
	return s.do(ctx, "start", name)
}
func (s systemdService) Stop(ctx context.Context, name string) error {
	return s.do(ctx, "stop", name)
}
func (s systemdService) Restart(ctx context.Context, name string) error {
	return s.do(ctx, "restart", name)
}

func (s systemdService) do(ctx context.Context, action, name string) error {
	argv, err := s.argv(action, name)
	if err != nil {
		return err
	}
	_, err = runArgv(ctx, argv)
	return err
}

// --- 进程（语义对齐 procutil：进程组 + Pdeathsig）---

func applyChildAttrs(cmd *exec.Cmd, interactive bool) {
	if interactive {
		// 直连控制终端时不得 Setpgid，否则子进程读终端收 SIGTTIN 卡死。
		cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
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
