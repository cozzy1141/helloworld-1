//go:build !windows

package relay

import "syscall"

func probeDF(path string) (avail, total any) {
	var st syscall.Statfs_t
	if syscall.Statfs(path, &st) != nil {
		return nil, nil
	}
	bs := uint64(st.Bsize)
	return st.Bavail * bs, st.Blocks * bs
}
