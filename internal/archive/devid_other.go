//go:build !(aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris)

package archive

import "os"

// workspaceDeviceID 在无 Unix st_dev 的平台上显式返回 UNKNOWN；
// manifest 用 st_dev_known=false 表示，绝不伪造 0 当成真实设备号。
func workspaceDeviceID(os.FileInfo) (uint64, bool) { return 0, false }
