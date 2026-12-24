//go:build darwin

package procutil

import "syscall"

// macOS has no Pdeathsig/prctl parent-death signal. Children get their own
// process group (group kill via terminateGroup/orphan sweep); a SIGKILLed
// serve can leave children until the next serve's orphan sweep reaps them.
func childSysProcAttr(interactive bool) *syscall.SysProcAttr {
	if interactive {
		return &syscall.SysProcAttr{}
	}
	return &syscall.SysProcAttr{Setpgid: true}
}
