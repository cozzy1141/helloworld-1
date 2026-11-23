// Package procutil 提供 bridge 拉起子进程时的统一安全属性。
//
// 背景：codeg 的 ACP adapter 由 codeg-server 直接 spawn，adapter 再 spawn CLI/
// shim/tool。如果 adapter 被 kill，而后代仍持有继承来的 ACP stdout 管道，
// codeg 的读线程就永远等不到 EOF，留下僵尸 acp-conn 线程。
//
// 对 bridge 自己拉起的本地子进程，统一加：
//   - Pdeathsig: 父进程（bridge）被 SIGKILL 时内核直接杀掉子进程；
//   - Setpgid: 子进程独立成组，便于整组终止，避免漏掉孙进程。
package procutil

import (
	"os"
	"syscall"
)

// ChildSysProcAttr 返回 bridge 拉起本地会话子进程时应使用的属性。
//
// Pdeathsig 在父进程死亡时触发；它不随子进程再 fork 传播，所以对“子进程
// 再拉起孙进程”的链路，调用方仍应在退出时 kill 整个进程组。
func ChildSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		Setpgid:   true,
		Pdeathsig: syscall.SIGKILL,
	}
}

// ChildSysProcAttrFor 在 ChildSysProcAttr 的基础上处理“前台交互”这一种情况。
//
// interactive 表示子进程会直接使用调用方的控制终端（用户在前台跑
// `bridge claude`，stdin 就是 tty）。这种场景**绝不能 Setpgid**：新进程组不是
// 终端的前台进程组，子进程第一次 read(2) 读终端会收到 SIGTTIN 并被停住，
// 表现是整个会话“卡死”（2026-11-23 实测：Setpgid 后子进程状态 T、waitpid
// 永不返回；不 Setpgid 则正常阻塞在 read 上）。
//
// Pdeathsig 在两种情况下都保留——“adapter 被 kill、后代继续持有 ACP 管道”
// 才是要防的那个僵尸来源，它和进程组无关。
func ChildSysProcAttrFor(interactive bool) *syscall.SysProcAttr {
	if interactive {
		return &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	}
	return ChildSysProcAttr()
}

// IsTerminal 报告 f 是否是控制终端（字符设备即认定）。
func IsTerminal(f *os.File) bool {
	if f == nil {
		return false
	}
	st, err := f.Stat()
	if err != nil {
		return false
	}
	return st.Mode()&os.ModeCharDevice != 0
}

// SignalGroup 向 pid 所在的整个进程组发信号。
func SignalGroup(pid int, sig syscall.Signal) error {
	if pid <= 1 {
		return syscall.EINVAL
	}
	return syscall.Kill(-pid, sig)
}

// SignalChild 按 spawn 时的实际选择转发信号。
//
// ownGroup 必须与 SysProcAttr.Setpgid 的取值一致：自成组时发给整组（连孙进程
// 一起带走），否则只发给子进程本身——对非组长发 -pid 会打到别人的进程组上。
func SignalChild(pid int, ownGroup bool, sig syscall.Signal) error {
	if ownGroup {
		return SignalGroup(pid, sig)
	}
	if pid <= 1 {
		return syscall.EINVAL
	}
	return syscall.Kill(pid, sig)
}
