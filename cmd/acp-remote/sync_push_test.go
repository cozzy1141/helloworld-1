package main

// BRIDGE-PUSH-FD-LEAK-20261223：同步失败分类、指数退避与跨进程锁的单元回归。

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/client"
)

func TestSyncRetryBackoffExponentialWithJitterAndCap(t *testing.T) {
	t.Setenv("BRIDGE_SYNC_RETRY_BASE", "1s")
	for failures := 1; failures <= 10; failures++ {
		want := time.Second << (failures - 1)
		if want > 60*time.Second {
			want = 60 * time.Second
		}
		for i := 0; i < 20; i++ {
			got := syncRetryBackoff(failures)
			lo := want - want/10
			hi := want + want/10
			if got < lo || got > hi {
				t.Fatalf("failures=%d backoff=%s want in [%s,%s]", failures, got, lo, hi)
			}
		}
	}
}

func TestClassifySyncFailure(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want syncFailureClass
	}{
		{"timeout", fmt.Errorf("push: %w", context.DeadlineExceeded), syncFailureTransient},
		{"canceled", fmt.Errorf("push: %w", context.Canceled), syncFailurePermanent},
		{"http503", &client.HTTPStatusError{Code: 503}, syncFailureTransient},
		{"http429", &client.HTTPStatusError{Code: 429}, syncFailureTransient},
		{"http403", &client.HTTPStatusError{Code: 403}, syncFailurePermanent},
		{"http400", &client.HTTPStatusError{Code: 400}, syncFailurePermanent},
		{"reset", errors.New("read: connection reset by peer"), syncFailureTransient},
		{"deterministic", errors.New("manifest invalid: bad path"), syncFailurePermanent},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := classifySyncFailure(tc.err)
			if got != tc.want {
				t.Fatalf("class=%s want %s", got, tc.want)
			}
		})
	}
}

func TestSyncLockSerializesSameTargetOnly(t *testing.T) {
	t.Setenv("BRIDGE_STATE_DIR", t.TempDir())
	ctx := context.Background()
	a, err := acquireSyncLock(ctx, "/work/one", "/work/remote")
	if err != nil {
		t.Fatal(err)
	}
	defer releaseSyncLock(a)

	// 同一 (local, remote)：第二个句柄必须等（这里用短超时证明互斥）。
	wctx, cancel := context.WithTimeout(ctx, 100*time.Millisecond)
	defer cancel()
	if b, err := acquireSyncLock(wctx, "/work/one", "/work/remote"); err == nil {
		releaseSyncLock(b)
		t.Fatal("同一目标不应并发拿到锁")
	} else if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("等锁错误=%v want deadline", err)
	}

	// 不同目标：立即可得。
	b, err := acquireSyncLock(ctx, "/work/two", "/work/remote")
	if err != nil {
		t.Fatalf("不同目标不应互相阻塞: %v", err)
	}
	releaseSyncLock(b)

	if syncLockPath("/work/one", "/work/r") == syncLockPath("/work/two", "/work/r") {
		t.Fatal("不同 workspace 的锁路径不能相同")
	}
}
