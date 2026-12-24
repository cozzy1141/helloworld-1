package client

// Stream kind 标签：relay 数据面按 kind 分账（acp/fs/exec/session-sync/
// push/health），定量 ACP 流与转录拉取/session-git 等重复传输各占多少。
// client 在每个请求上打 X-Bridge-Stream-Kind 头，relay 读首包分类；
// 签名只覆盖 method/path/query/bodyHash，加头不影响 HMAC，旧执行端忽略。
//
// 归因精确性：显式 kind（WithStreamKind，session-sync/push 等短调用）
// 同时关 keep-alive，保证一流一类；默认 kind 按路径推导，连接复用时
// relay 按首请求归因（近似，见 relay 侧注释）。acp 是 WS 长流，天然一流一类。

import (
	"context"
	"net/http"
	"strings"
)

// StreamKindHeader 是 kind 标签请求头名（relay 侧同名解析）。
const StreamKindHeader = "X-Bridge-Stream-Kind"

// Stream kind 白名单（relay 侧同一集合；非白名单一律 unknown，防 face 爆炸）。
const (
	StreamKindACP         = "acp"
	StreamKindFS          = "fs"
	StreamKindExec        = "exec"
	StreamKindSessionSync = "session-sync"
	StreamKindPush        = "push"
	StreamKindHealth      = "health"
	StreamKindUnknown     = "unknown"
)

type streamKindCtxKey struct{}

// WithStreamKind 给 ctx 标注 stream kind，该 ctx 发出的请求打标且
// 关 keep-alive（一流一类，归因精确）。非白名单值原样透传由 relay
// 归 unknown，但仍关 keep-alive——调用方应只传白名单常量。
func WithStreamKind(ctx context.Context, kind string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, streamKindCtxKey{}, strings.TrimSpace(kind))
}

// StreamKindFromContext 返回 ctx 显式标注的 kind（无标注为空）。
func StreamKindFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	k, _ := ctx.Value(streamKindCtxKey{}).(string)
	return k
}

// DefaultStreamKind 按请求路径推导默认 kind（无显式标注时）。
func DefaultStreamKind(method, path string) string {
	switch {
	case strings.HasSuffix(path, "/v1/session"):
		return StreamKindACP
	case strings.HasSuffix(path, "/v1/exec"):
		return StreamKindExec
	case strings.HasSuffix(path, "/v1/health"), strings.HasSuffix(path, "/v1/sysinfo"),
		strings.HasSuffix(path, "/v1/procs"):
		return StreamKindHealth
	case strings.HasSuffix(path, "/v1/fs/put"):
		return StreamKindPush
	case strings.Contains(path, "/v1/fs/"):
		return StreamKindFS
	default:
		return StreamKindUnknown
	}
}

// applyStreamKind 在 sign  choke point 给请求打标。显式 kind 关
// keep-alive；默认 kind 只打标不改连接复用行为。
func applyStreamKind(req *http.Request) {
	if req == nil || req.URL == nil {
		return
	}
	if k := StreamKindFromContext(req.Context()); k != "" {
		req.Header.Set(StreamKindHeader, k)
		req.Close = true
		return
	}
	req.Header.Set(StreamKindHeader, DefaultStreamKind(req.Method, req.URL.Path))
}
