//go:build linux

package client

// BRIDGE-PUSH-FD-LEAK-20261223 fail-first：
// 推送暂存文件是 unlink 后只留 fd 的（HIB-STREAM-PUSH-FIX）。如果打包不响应
// ctx，取消/超时后仍会把整包压完，deleted spool fd 就一直活着，deleted_open
// 随重试增长。这里在 PushDirStream 仍在压包时取消，要求 1s 内该 fd 归零。
//
// 与 push_stream_fd_test.go 的区别：那个夹具在 PushDirStream 返回后才检查，
// 此时 defer 已关闭 fd，压包再慢也看不到旧泄漏；本夹具在压包进行中轮询
// /proc/self/fd，因此旧实现（忽略 ctx）会稳定红。

import (
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// countDeletedSpoolFDs 统计本进程里指向 spool 目录的、已 unlink 的 bridge-push fd。
func countDeletedSpoolFDs(t *testing.T, spool string) int {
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

func TestPushDirStreamCancelReleasesSpoolFDWhileCompressing(t *testing.T) {
	spool := t.TempDir()
	t.Setenv("BRIDGE_SYNC_SPOOL_DIR", spool)
	local := t.TempDir()
	f, err := os.Create(filepath.Join(local, "big.bin"))
	if err != nil {
		t.Fatal(err)
	}
	chunk := make([]byte, 1<<20)
	// 32MiB 不可压缩数据 + 127 个硬链接：tar 会把每个路径都当常规文件完整读一遍，
	// 旧实现忽略 ctx 时取消后还要压 ~4GiB，fd 不可能在 250ms 内关闭；固定实现
	// 在每个拷贝块前查 ctx，取消后立刻停。硬链接不额外占盘。
	for i := 0; i < 32; i++ {
		if _, err := rand.Read(chunk); err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write(chunk); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 127; i++ {
		if err := os.Link(filepath.Join(local, "big.bin"), filepath.Join(local, fmt.Sprintf("big-%03d.bin", i))); err != nil {
			t.Fatal(err)
		}
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	c := New(Backend{URL: srv.URL, Token: "test-token"})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := c.PushDirStream(ctx, local, "/work/deleted-open-fd", 0)
		done <- err
	}()

	// 先等到暂存 fd 真的出现，再取消；否则可能取消发生在 CreateTemp 之前。
	appear := time.Now().Add(10 * time.Second)
	for countDeletedSpoolFDs(t, spool) == 0 {
		if time.Now().After(appear) {
			t.Fatal("10s 内未见 bridge-push 暂存 fd")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()

	// 250ms 内必须归零；记录截止时刻的剩余数，之后再等 goroutine 收尾做清理。
	deadline := time.Now().Add(250 * time.Millisecond)
	remaining := -1
	for time.Now().Before(deadline) {
		if n := countDeletedSpoolFDs(t, spool); n == 0 {
			remaining = 0
			break
		} else {
			remaining = n
		}
		time.Sleep(10 * time.Millisecond)
	}
	if remaining < 0 {
		remaining = countDeletedSpoolFDs(t, spool)
	}

	select {
	case <-done:
	case <-time.After(60 * time.Second):
		t.Fatalf("PushDirStream 在取消后 60s 仍未退出（截止时 deleted spool fd=%d）", remaining)
	}
	if remaining != 0 {
		t.Fatalf("ctx 取消 250ms 后仍有 %d 个 bridge-push fd 未关闭（deleted_open 会随重试增长）", remaining)
	}
}
