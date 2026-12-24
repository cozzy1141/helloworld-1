package relay

// Stream kind 分账：relay 计数按流量类别拆分（acp/fs/exec/session-sync/
// push/health/unknown），定量 ACP 主流与转录拉取/session-git 等重复传输
// 各占多少——此前只有 payload 总量，占比只能机制推断。
//
// 分类只读控制面->执行端方向的首包 HTTP 头（client 打的
// X-Bridge-Stream-Kind 标签优先，无标签按请求路径推导），字节原样回放
// 进隧道，不解析/不改写业务内容。显式标签的短调用 client 关 keep-alive
// （一流一类，归因精确）；默认标签连接复用时按首请求归因（近似）。
// 各 kind in/out 之和恒等于 control_in/out 总量（含 unknown 兜底）。

import (
	"bytes"
	"net"
	"strings"
	"sync/atomic"
	"time"
)

// Stream kind 白名单（client 侧 internal/client/stream_kind.go 同一集合）。
const (
	KindACP         = "acp"
	KindFS          = "fs"
	KindExec        = "exec"
	KindSessionSync = "session-sync"
	KindPush        = "push"
	KindHealth      = "health"
	KindUnknown     = "unknown"
)

var streamKinds = []string{
	KindACP, KindFS, KindExec, KindSessionSync, KindPush, KindHealth, KindUnknown,
}

func kindIndex(kind string) int {
	for i, k := range streamKinds {
		if k == kind {
			return i
		}
	}
	return len(streamKinds) - 1 // unknown
}

// KindStats 是单个 stream kind 的累计分账（进程生命周期，重启清零）。
// In = 控制面->执行端字节，Out = 执行端->控制面字节，与 control 面同口径。
type KindStats struct {
	Streams uint64 `json:"streams"`
	In      uint64 `json:"in"`
	Out     uint64 `json:"out"`
}

type kindCounters struct {
	streams atomic.Uint64
	in      atomic.Uint64
	out     atomic.Uint64
}

// classifyStreamHead 从首包 HTTP 请求头分类。标签白名单优先；无标签
// 按路径推导（与 client.DefaultStreamKind 同表）；非 HTTP/无法解析
// 一律 unknown（字节照常转发与计数）。
func classifyStreamHead(head []byte) string {
	// 请求行：METHOD SP PATH SP HTTP/x
	lineEnd := bytes.Index(head, []byte("\r\n"))
	if lineEnd < 0 {
		return KindUnknown
	}
	parts := strings.SplitN(string(head[:lineEnd]), " ", 3)
	if len(parts) < 3 || !strings.HasPrefix(parts[2], "HTTP/") {
		return KindUnknown
	}
	path := parts[1]
	if i := strings.IndexByte(path, '?'); i >= 0 {
		path = path[:i]
	}
	// 头部扫描找 kind 标签（大小写不敏感）。
	rest := head[lineEnd+2:]
	for len(rest) > 0 {
		i := bytes.Index(rest, []byte("\r\n"))
		var line []byte
		if i < 0 {
			line, rest = rest, nil
		} else {
			line, rest = rest[:i], rest[i+2:]
		}
		if len(line) == 0 {
			break
		}
		name, value, ok := strings.Cut(string(line), ":")
		if ok && strings.EqualFold(strings.TrimSpace(name), "x-bridge-stream-kind") {
			k := strings.ToLower(strings.TrimSpace(value))
			for _, w := range streamKinds {
				if k == w {
					return k
				}
			}
			return KindUnknown // 非白名单标签不建新账
		}
	}
	switch {
	case strings.HasSuffix(path, "/v1/session"):
		return KindACP
	case strings.HasSuffix(path, "/v1/exec"):
		return KindExec
	case strings.HasSuffix(path, "/v1/health"), strings.HasSuffix(path, "/v1/sysinfo"),
		strings.HasSuffix(path, "/v1/procs"):
		return KindHealth
	case strings.HasSuffix(path, "/v1/fs/put"):
		return KindPush
	case strings.Contains(path, "/v1/fs/"):
		return KindFS
	default:
		return KindUnknown
	}
}

const (
	// peek 上限：请求头（含签名/标签）远小于此；超限按已读部分分类。
	streamHeadPeekMax = 16 << 10
	// peek 总时限：HTTP/WS 客户端连接后立即发请求；超时按 unknown
	// 放行，绝不因分类把流挂死。
	streamHeadPeekTimeout = 2 * time.Second
)

// peekStreamHead 读控制面首包（至请求头结束/上限/超时），返回已读
// 字节（调用方原样回放）与分类 kind。读错误/EOF 时返回已读部分。
func peekStreamHead(conn net.Conn) ([]byte, string) {
	defer func() { _ = conn.SetReadDeadline(time.Time{}) }()
	var buf []byte
	chunk := make([]byte, 4096)
	for len(buf) < streamHeadPeekMax {
		if len(buf) == 0 {
			_ = conn.SetReadDeadline(time.Now().Add(streamHeadPeekTimeout))
		} else {
			// 已有首包但头未齐：只给短 grace 等后续分段，避免
			// 非 HTTP 原始流（发完就等回包）被分类挂住。
			_ = conn.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
		}
		n, err := conn.Read(chunk)
		if n > 0 {
			buf = append(buf, chunk[:n]...)
		}
		if bytes.Contains(buf, []byte("\r\n\r\n")) || err != nil {
			break
		}
	}
	return buf, classifyStreamHead(buf)
}
