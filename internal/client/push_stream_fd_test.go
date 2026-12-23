//go:build linux

package client

// BRIDGE-PUSH-FD-LEAK-20261223 fail-first：
// 推送暂存文件是 unlink 后只留 fd 的（HIB-STREAM-PUSH-FIX）。如果打包不响应
// ctx，取消/超时后仍会把整包压完，fd 就一直活着，deleted_open 随重试增长。
// 这里用 128MiB 不可压缩数据把打包拖长，取消后要求 1s 内 spool fd 归零。

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// deletedSpoolFDs 统计本进程里指向 spool 目录的、已 unlink 的 bridge-push fd。
func deletedSpoolFDs(t *testing.T, spool string) int {
	t.Helper()
	ents, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatalf("读 /proc/self/fd: %v", err)
	}
	n := 0
	for _, e := range ents {
		target, err := os.Readlink(filepath.Join("/proc/self/fd", e.Name()))
		if err != nil {
			continue // fd 已关闭
		}
		if strings.Contains(target, spool) &&
			strings.Contains(filepath.Base(target), "bridge-push-") &&
			strings.HasSuffix(target, " (deleted)") {
			n++
		}
	}
	return n
}

func TestPushDirStreamCancelClosesSpoolFD(t *testing.T) {
	spool := t.TempDir()
	t.Setenv("BRIDGE_SYNC_SPOOL_DIR", spool)
	local := t.TempDir()
	f, err := os.Create(filepath.Join(local, "big.bin"))
	if err != nil {
		t.Fatal(err)
	}
	chunk := bytes.Repeat([]byte{0xA5}, 1<<20)
	for i := 0; i < 128; i++ {
		if _, err := f.Write(chunk); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(50 * time.Millisecond)
		cancel()
	}()
	c := &Client{}
	if _, err := c.PushDirStream(ctx, local, "/work/cancel-fd", 0); err == nil {
		t.Fatal("取消后 PushDirStream 应返回错误")
	}

	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if deletedSpoolFDs(t, spool) == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("ctx 取消 1s 后仍有 %d 个 bridge-push fd 未关闭（deleted_open 会随重试增长）",
		deletedSpoolFDs(t, spool))
}
