//go:build linux

package procutil

import "syscall"

// Linux: own process group + Pdeathsig so children die with serve even
// when serve is SIGKILLed (lease/container contract).
func childSysProcAttr(interactive bool) *syscall.SysProcAttr {
	if interactive {
		return &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	}
	return &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
}
