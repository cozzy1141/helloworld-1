// Package sessiontmp 把一个会话的临时目录钉在会话自己的 sessions 目录下，
// 避免同租约的多个 lane 共用 /tmp 时互相踩日志和临时文件。
//
// 执行端 buildEnvHome 默认写死 TMPDIR=/tmp，而 session 启动路径没有 extra
// env 注入点，所以由控制面在 argv wrapper / acp envPairs 里覆盖。
package sessiontmp

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/piauth"
)

const subDir = "tmp"

// Root 返回执行端上报的 pi sessions 根目录。
// 与 cmd/bridge 原先的 remoteSessionsDir 同规则：显式环境 > health > child_home。
func Root(h client.Health) string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REMOTE_SESSION_DIR")); v != "" {
		return filepath.Clean(v)
	}
	if v := strings.TrimSpace(h.PiSessionDir); v != "" && filepath.IsAbs(v) {
		return filepath.Clean(v)
	}
	return filepath.Join(piauth.RemoteAgentDir(h), "sessions")
}

// Dir 返回 sessions 根下的会话专属临时目录。根为空时不注入，
// 防止在拿不到 sessions 目录时把 TMPDIR 指到一个不存在的相对路径。
func Dir(sessionsRoot string) string {
	sessionsRoot = strings.TrimSpace(sessionsRoot)
	if sessionsRoot == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(sessionsRoot), subDir)
}

// Ensure 在执行端创建临时目录。创建失败只记日志并返回 false，
// 由调用方决定是否回退到执行端默认的 /tmp；绝不阻塞建会话。
func Ensure(ctx context.Context, c *client.Client, dir string, logf func(format string, args ...any)) bool {
	if dir == "" {
		return false
	}
	if c == nil {
		if logf != nil {
			logf("SESSION-TMP-MKDIR-FAIL dir=%s err=no client（TMPDIR 保持执行端默认，继续建会话）", dir)
		}
		return false
	}
	tctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	const script = `mkdir -p "$1"`
	code, err := c.Exec(tctx, client.ExecReq{
		Argv:     []string{"/bin/sh", "-c", script, "sh", dir},
		Cwd:      "/tmp",
		TimeoutS: 10,
	}, nil)
	if err != nil || code != 0 {
		if logf != nil {
			logf("SESSION-TMP-MKDIR-FAIL dir=%s code=%d err=%v（TMPDIR 保持执行端默认，继续建会话）", dir, code, err)
		}
		return false
	}
	return true
}

// MergeEnv 返回 envPairs 的副本，把 TMPDIR 设为 dir（覆盖已有同名项）。
// 不修改传入切片，避免多次换后端时把上一条租约的 TMPDIR 带过去。
func MergeEnv(envPairs []string, dir string) []string {
	if dir == "" {
		return envPairs
	}
	out := make([]string, 0, len(envPairs)+1)
	for _, kv := range envPairs {
		if k, _, _ := strings.Cut(kv, "="); k == "TMPDIR" {
			continue
		}
		out = append(out, kv)
	}
	return append(out, "TMPDIR="+dir)
}
