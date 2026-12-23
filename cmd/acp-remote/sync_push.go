package main

// 工作区同步的跨进程单飞、失败分类与退避（BRIDGE-PUSH-FD-LEAK-20261223）。
//
// 事故里多路 acp-remote 对同一 workspace 反复重写 ~580MB 的 tar.gz：每份
// 暂存文件都被 unlink 后仍由 fd 持有（deleted_open），失败又立刻重试。
// 这里把三件事拆开：
//   - 单飞：同一 (local, remote) 用 flock 串行化，等锁期间不压缩、不建暂存文件；
//   - 分类：确定性错误（4xx/清单无效/取消）不重试，瞬态（超时/5xx/网络）才退避；
//   - 去重：拿到锁后复查远端 manifest，等锁期间别人已推完就直接复用。

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/archive"
	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/dispatch"
	"github.com/stickland1101/bridge/internal/fslock"
)

// syncFailureClass 区分“再试也没用”和“过一会儿可能好”。
type syncFailureClass string

const (
	syncFailureTransient syncFailureClass = "transient"
	syncFailurePermanent syncFailureClass = "permanent"
)

// classifySyncFailure 把同步错误归类。宁可把未知错误当 permanent（不放大
// 重试），只有明确可恢复的才当 transient。
func classifySyncFailure(err error) (syncFailureClass, string) {
	if err == nil {
		return syncFailurePermanent, "nil"
	}
	if errors.Is(err, context.Canceled) {
		return syncFailurePermanent, "canceled"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return syncFailureTransient, "timeout"
	}
	var he *client.HTTPStatusError
	if errors.As(err, &he) {
		switch he.Code {
		case 408, 425, 429, 500, 502, 503, 504:
			return syncFailureTransient, fmt.Sprintf("http_%d", he.Code)
		}
		return syncFailurePermanent, fmt.Sprintf("http_%d", he.Code)
	}
	if archive.IsUnreadableFile(err) {
		return syncFailurePermanent, "unreadable"
	}
	if isTransientSpawnError(err) {
		return syncFailureTransient, "network"
	}
	return syncFailurePermanent, "deterministic"
}

// syncRetryBackoff 是同步失败的退避：2s 起、60s 封顶、±20% 抖动。
// 抖动避免多路 lane 在同一秒一起重试，又把带宽打满。
// BRIDGE_SYNC_RETRY_BASE 可覆盖基数（测试/演练用）。
func syncRetryBackoff(failures int) time.Duration {
	base := 2 * time.Second
	if v := strings.TrimSpace(os.Getenv("BRIDGE_SYNC_RETRY_BASE")); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			base = d
		}
	}
	const max = 60 * time.Second
	d := base
	for i := 1; i < failures; i++ {
		d *= 2
		if d >= max {
			d = max
			break
		}
	}
	if d > max {
		d = max
	}
	// ±20% 抖动（用纳秒整数，避免浮点累积误差）。
	jitter := time.Duration(rand.Int64N(int64(d)/5+1)) - d/10
	return d + jitter
}

// syncLockDir 是跨进程同步锁目录。绝不能放 TMPDIR：执行端每个会话的
// TMPDIR 都不同（sessiontmp），锁就失去意义。默认跟 dispatch 状态目录走。
func syncLockDir() string {
	if d := strings.TrimSpace(os.Getenv("BRIDGE_SYNC_LOCK_DIR")); d != "" {
		return d
	}
	return filepath.Join(dispatch.DefaultStateDir(), "sync-locks")
}

// syncLockPath 按 (local, remote) 生成稳定锁文件名：不同 workspace 不互相
// 阻塞，同一 workspace+remote 的所有进程落到同一个 inode。
func syncLockPath(localCwd, remoteCwd string) string {
	sum := sha256.Sum256([]byte(filepath.Clean(localCwd) + "\x00" + filepath.Clean(remoteCwd)))
	return filepath.Join(syncLockDir(), hex.EncodeToString(sum[:8])+".lock")
}

// acquireSyncLock 取跨进程排他锁；ctx 结束时返回 ctx.Err()（不持锁）。
func acquireSyncLock(ctx context.Context, localCwd, remoteCwd string) (*os.File, error) {
	dir := syncLockDir()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("创建同步锁目录 %s: %w", dir, err)
	}
	f, err := os.OpenFile(syncLockPath(localCwd, remoteCwd), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := fslock.LockContext(ctx, f, true); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func releaseSyncLock(f *os.File) {
	if f == nil {
		return
	}
	_ = fslock.Unlock(f)
	_ = f.Close()
}

// remoteManifestMatches 读远端 manifest 并与本地整体 hash 比较。
// 远端没有 manifest 视为不一致（需要整推），不是错误。
func remoteManifestMatches(ctx context.Context, c workspaceSyncClient, remoteCwd string, local *archive.WorkspaceManifest) (bool, error) {
	if local == nil || local.Hash == "" {
		return false, nil
	}
	path := strings.TrimRight(remoteCwd, "/") + "/" + archive.WorkspaceManifestFile
	raw, err := c.GetFile(ctx, path)
	if err != nil {
		if errors.Is(err, client.ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	remote, err := archive.ParseWorkspaceManifest(raw)
	if err != nil {
		return false, nil
	}
	rh, err := remote.ComputeHash()
	if err != nil {
		return false, nil
	}
	return rh == local.Hash, nil
}

// alreadyPushed/markPushed 是进程内去重：spawn 重试会再次进入预同步，
// 同一 (local, remote, manifest hash) 已推成功过就不必重压整包。
func (r *acpRunner) alreadyPushed(key string) bool {
	r.pushedMu.Lock()
	defer r.pushedMu.Unlock()
	_, ok := r.pushedThisProcess[key]
	return ok
}

func (r *acpRunner) markPushed(key string) {
	r.pushedMu.Lock()
	defer r.pushedMu.Unlock()
	if r.pushedThisProcess == nil {
		r.pushedThisProcess = make(map[string]struct{})
	}
	r.pushedThisProcess[key] = struct{}{}
}
