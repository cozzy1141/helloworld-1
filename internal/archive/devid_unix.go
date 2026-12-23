//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package archive

import (
	"os"
	"syscall"
)

// workspaceDeviceID 返回文件所在文件系统的 st_dev。
// 只用于 manifest 判别“源目录是否跨设备/是否雪球自包含”，不参与同步决策。
func workspaceDeviceID(fi os.FileInfo) (uint64, bool) {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, false
	}
	return uint64(st.Dev), true
}
