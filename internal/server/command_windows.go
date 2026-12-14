//go:build windows

package server

import (
	"os/exec"
	"path/filepath"
	"strings"
)

// newProcCommand 解析 Windows 的 npm 包装器：pi/claude 这类 CLI 常以
// pi.cmd / claude.cmd 发行，CreateProcess 不能直接执行 .cmd，必须经 cmd.exe。
// 解析不到（例如已经是 .exe 或系统命令）时保持原样。
func newProcCommand(argv []string) *exec.Cmd {
	if len(argv) == 0 {
		return exec.Command("")
	}
	name := argv[0]
	if !strings.ContainsAny(name, `/\`) {
		if p, err := exec.LookPath(name); err == nil {
			name = p
		}
	}
	switch strings.ToLower(filepath.Ext(name)) {
	case ".cmd", ".bat":
		args := append([]string{"/d", "/s", "/c", name}, argv[1:]...)
		return exec.Command("cmd.exe", args...)
	}
	return exec.Command(name, argv[1:]...)
}
