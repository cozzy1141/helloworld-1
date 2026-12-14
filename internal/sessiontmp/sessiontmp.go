// Package sessiontmp 把一个会话的临时目录钉在会话自己的 sessions 目录下，
// 避免同租约的多个 lane 共用 /tmp 时互相踩日志和临时文件。
//
// 执行端 buildEnvHome 默认写平台临时目录（Linux /tmp，Windows %TEMP%），
// 而 session 启动路径没有 extra env 注入点，所以由控制面在 argv wrapper /
// acp envPairs 里覆盖。Windows serve 不走 POSIX shell wrapper，仍用执行端
// 默认 TEMP；本包的目录/环境计算在两边都保持形状正确。
package sessiontmp

import (
	"context"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/piauth"
	"github.com/stickland1101/bridge/internal/remotepath"
)

const subDir = "tmp"

// Root 返回执行端上报的 pi sessions 根目录。
// 与 cmd/bridge 原先的 remoteSessionsDir 同规则：显式环境 > health > child_home。
func Root(h client.Health) string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REMOTE_SESSION_DIR")); v != "" {
		return remotepath.Clean(v)
	}
	if v := strings.TrimSpace(h.PiSessionDir); v != "" && remotepath.IsAbs(v) {
		return remotepath.Clean(v)
	}
	return remotepath.Join(piauth.RemoteAgentDir(h), "sessions")
}

// Dir 返回 sessions 根下的会话专属临时目录。根为空时不注入，
// 防止在拿不到 sessions 目录时把 TMPDIR 指到一个不存在的相对路径。
func Dir(sessionsRoot string) string {
	sessionsRoot = strings.TrimSpace(sessionsRoot)
	if sessionsRoot == "" {
		return ""
	}
	return remotepath.Join(remotepath.Clean(sessionsRoot), subDir)
}

// Ensure 在执行端创建临时目录。创建失败只记日志并返回 false，
// 由调用方决定是否回退到执行端默认临时目录；绝不阻塞建会话。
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
	req := client.ExecReq{
		Argv:     []string{"/bin/sh", "-c", `mkdir -p "$1"`, "sh", dir},
		Cwd:      "/tmp",
		TimeoutS: 10,
	}
	if remotepath.IsWindowsAbs(dir) {
		// 没有 sh：把 cwd 指到目标目录，服务端 handleExec 会 MkdirAll(cwd)；
		// 命令本身只做一次无副作用的 exit。不要用 PowerShell，SYSTEM 下执行
		// 策略可能拦脚本。
		req.Argv = []string{"cmd.exe", "/d", "/c", "exit", "0"}
		req.Cwd = dir
	}
	code, err := c.Exec(tctx, req, nil)
	if err != nil || code != 0 {
		if logf != nil {
			logf("SESSION-TMP-MKDIR-FAIL dir=%s code=%d err=%v（TMPDIR 保持执行端默认，继续建会话）", dir, code, err)
		}
		return false
	}
	return true
}

// MergeEnv 返回 envPairs 的副本，把临时目录设为 dir（覆盖已有同名项）。
// Windows 的 Node/CMD 认 TMP/TEMP 而不是 TMPDIR，所以 Windows 路径同时设三个；
// 不修改传入切片，避免多次换后端时把上一条租约的临时目录带过去。
func MergeEnv(envPairs []string, dir string) []string {
	if dir == "" {
		return envPairs
	}
	keys := map[string]bool{"TMPDIR": true}
	if remotepath.IsWindowsAbs(dir) {
		keys["TMP"] = true
		keys["TEMP"] = true
	}
	out := make([]string, 0, len(envPairs)+3)
	for _, kv := range envPairs {
		if k, _, _ := strings.Cut(kv, "="); keys[strings.ToUpper(k)] {
			continue
		}
		out = append(out, kv)
	}
	out = append(out, "TMPDIR="+dir)
	if remotepath.IsWindowsAbs(dir) {
		out = append(out, "TMP="+dir, "TEMP="+dir)
	}
	return out
}
