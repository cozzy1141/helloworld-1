// Package piauth 把控制面的 pi 配置同步到远端 agent 目录。
//
// 原来只活在 cmd/bridge 的 shim（prepareBackend）里：直接跑 pi 的会话会
// 经过 shim，认证自然被推上去；但 codeg 的 ACP 会话（cmd/acp-remote）是
// 直接拨 /v1/session，不走 shim——轮转后全新运行时上没有 auth.json，
// Pi 在 session/new 就报 authRequired，整个会话起不来。
// 这里把它抽成共享包，让 shim 与 acp-remote 在建会话前都调同一份同步。
package piauth

import (
	"bytes"
	"context"
	"os"
	"os/user"
	"path/filepath"
	"strings"

	"github.com/stickland1101/bridge/internal/client"
)

// Files 是同步的配置文件名。
var Files = []string{"auth.json", "models.json", "settings.json"}

// RemoteAgentDir 按后端 health 算出远端 pi 配置目录。
// 规则：BRIDGE_REMOTE_AGENT_DIR 环境变量 > health 自报的 PiAgentDir >
// health 自报的 ChildHome 下 .pi/agent > /tmp/.pi/agent（Colab 默认）。
func RemoteAgentDir(h client.Health) string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REMOTE_AGENT_DIR")); v != "" {
		return filepath.Clean(v)
	}
	if v := strings.TrimSpace(h.PiAgentDir); v != "" && filepath.IsAbs(v) {
		return filepath.Clean(v)
	}
	if v := strings.TrimSpace(h.ChildHome); v != "" && filepath.IsAbs(v) {
		return filepath.Join(filepath.Clean(v), ".pi", "agent")
	}
	return "/tmp/.pi/agent"
}

// Sync 把控制面 ~/.pi/agent 下的配置文件同步到远端目录。
//
// 判据必须是「内容是否一致」而不是「目录里条目够不够」：后者只在首次部署时
// 成立，之后控制面改了模型配置（例如补 compat 字段）执行端永远拿不到旧副本，
// 表现为配置改完不生效、只能手工同步。
//
// 失败只记日志、不返回错误：调用方继续建会话（与 shim 旧行为一致）；
// 远端缺认证时会话会在 session/new 报 authRequired，那时再排障。
func Sync(ctx context.Context, c *client.Client, remoteDir string, logf func(format string, args ...any)) {
	home := os.Getenv("HOME")
	if home == "" {
		if u, err := user.Current(); err == nil {
			home = u.HomeDir
		}
	}
	if home == "" {
		return
	}
	if remoteDir == "" {
		remoteDir = "/tmp/.pi/agent"
	}
	if logf == nil {
		logf = func(string, ...any) {}
	}

	for _, name := range Files {
		data, err := os.ReadFile(filepath.Join(home, ".pi", "agent", name))
		if err != nil {
			continue
		}
		if cur, gerr := c.GetFile(ctx, remoteDir+"/"+name); gerr == nil && bytes.Equal(cur, data) {
			continue
		}
		if err := c.PutFile(ctx, remoteDir, name, data, 0o600); err != nil {
			logf("AUTH-PUSH-ERR %s: %v", name, err)
			return
		}
		logf("AUTH-PUSH %s bytes=%d", name, len(data))
	}
}
