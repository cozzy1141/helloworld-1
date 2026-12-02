package archive

// HIB-WAKE-FIX：不可读文件必须在构建工作区清单/打包时“带路径”快速失败。
// 以前 walk 对权限错误 fail-open（当成空文件），唤醒路径会静默重试直到
// 外层超时，只留下一个没有路径的 420s 超时。

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestUnreadablePermissionIsTyped(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root 不受 0000 权限限制")
	}
	dir := t.TempDir()
	bad := filepath.Join(dir, "locked.bin")
	if err := os.WriteFile(bad, []byte("x"), 0o000); err != nil {
		t.Fatal(err)
	}
	err := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if p == bad {
			f, err := os.Open(p)
			if err != nil {
				if ue := unreadablePerm(p, err); ue != nil {
					return ue
				}
			} else {
				f.Close()
			}
		}
		return nil
	})
	if err == nil || !IsUnreadableFile(err) {
		t.Fatalf("权限错误应升级为 UnreadableFileError，实际 %v", err)
	}
	var ue *UnreadableFileError
	if !errors.As(err, &ue) || ue.Path != bad {
		t.Fatalf("错误里必须带路径: %+v", err)
	}
}

func TestUnreadableNonPermissionStaysFailOpen(t *testing.T) {
	if ue := unreadablePerm("/x", os.ErrNotExist); ue != nil {
		t.Fatalf("ENOENT 不应变成硬失败: %+v", ue)
	}
}
