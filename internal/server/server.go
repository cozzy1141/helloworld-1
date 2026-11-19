// Package server 实现 bridge 的执行端。
//
// 它只做三件事：跑命令、开会话、搬文件。
// 刻意不提供 shell 解释器入口——argv 直接 exec，杜绝 "cmd" 字符串拼接注入。
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/auth"
	"github.com/stickland1101/bridge/internal/sysprobe"
)

// Config 是执行端配置。
type Config struct {
	Listen       string        // 监听地址，HF Space 固定 :7860
	Name         string        // 后端名字，回传给客户端便于排障
	Token        string        // 共享密钥；为空则拒绝一切请求（fail-closed）
	AllowedRoots []string      // 允许的 cwd 前缀；为空表示不限制（仅建议本地用）
	MaxJobs      int           // 并发任务上限（一次性 exec / fs）
	MaxSessions  int           // 并发会话上限；<=0 表示与 MaxJobs 相同（旧行为）
	SessionIdle  time.Duration // 会话空闲上限：超时未收到任何帧即回收；0 表示不回收
	JobTimeout   time.Duration // 单任务默认超时
	MaxOutput    int64         // 单任务输出上限（字节）
	AllowSession bool          // 是否允许长驻会话
	ReadOnly     bool          // 只读模式：拒绝一切写操作（fs put / exec）
	TLSCert      string        // 证书路径；与 TLSKey 同时非空则启用 HTTPS
	TLSKey       string        // 私钥路径
	ExecLinger   time.Duration // exit 帧后继续持有连接的时间，给慢链路留最后一帧；0 表示立即关
}

// Server 是执行端 HTTP 服务。
type Server struct {
	cfg      Config
	sem      chan struct{} // 任务槽
	ssem     chan struct{} // 会话槽：与任务槽分开，长驻空闲会话不应占满 exec 并发
	started  time.Time
	upgrader websocket.Upgrader
	active   int64           // 已占任务槽
	sessions int64           // 已占会话槽
	probe    *sysprobe.Probe // 主机画像采集（保住上次采样才能算 cpu%/网速）
}

// New 构造服务端。
func New(cfg Config) *Server {
	if cfg.MaxJobs <= 0 {
		cfg.MaxJobs = 4
	}
	// 未显式配置时保持旧语义：会话上限 = 任务上限。
	if cfg.MaxSessions <= 0 {
		cfg.MaxSessions = cfg.MaxJobs
	}
	if cfg.JobTimeout <= 0 {
		cfg.JobTimeout = 15 * time.Minute
	}
	if cfg.MaxOutput <= 0 {
		cfg.MaxOutput = 8 << 20
	}
	if cfg.Name == "" {
		cfg.Name = "bridge"
	}
	// 根路径统一清洗，避免 "/work/" 与 "/work" 两种写法导致前缀判断漏判。
	for i, r := range cfg.AllowedRoots {
		cfg.AllowedRoots[i] = filepath.Clean(r)
	}
	return &Server{
		cfg:     cfg,
		sem:     make(chan struct{}, cfg.MaxJobs),
		ssem:    make(chan struct{}, cfg.MaxSessions),
		started: time.Now(),
		upgrader: websocket.Upgrader{
			ReadBufferSize:  32 << 10,
			WriteBufferSize: 32 << 10,
			// 非浏览器客户端不带 Origin；带了就必须同源，防止跨站 WebSocket 劫持。
			CheckOrigin: func(r *http.Request) bool {
				o := r.Header.Get("Origin")
				if o == "" {
					return true
				}
				return strings.Contains(o, r.Host)
			},
		},
		probe: sysprobe.New(),
	}
}

// Handler 返回带中间件的路由。
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleIndex)
	mux.HandleFunc("/v1/health", s.handleHealth)
	mux.HandleFunc("/v1/sysinfo", s.auth(s.handleSysInfo))
	mux.HandleFunc("/v1/procs", s.auth(s.handleProcs))
	mux.HandleFunc("/v1/kill", s.auth(s.handleKill))
	mux.HandleFunc("/v1/exec", s.auth(s.handleExec))
	mux.HandleFunc("/v1/session", s.auth(s.handleSession))
	mux.HandleFunc("/v1/fs/put", s.auth(s.handleFSPut))
	mux.HandleFunc("/v1/fs/get", s.auth(s.handleFSGet))
	mux.HandleFunc("/v1/fs/stat", s.auth(s.handleFSStat))
	return mux
}

// auth 校验 HMAC 签名。
//
// JSON 请求会把 body 读进内存参与哈希（上限 1MiB），这样 body 被篡改也能被发现。
// tar 上传是流式的，不参与哈希——完整性由 tar 结构与 TLS 保证。
func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.Token == "" {
			// fail-closed：没有配置密钥时一律拒绝，避免裸奔。
			http.Error(w, "server misconfigured: no token", http.StatusServiceUnavailable)
			return
		}
		ts := r.Header.Get(auth.HeaderTs)
		sig := r.Header.Get(auth.HeaderSig)
		if ts == "" || sig == "" {
			http.Error(w, "missing signature", http.StatusUnauthorized)
			return
		}
		bodyHash := ""
		if r.Method == http.MethodPost && strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
			buf, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
			if err != nil {
				http.Error(w, "read body", http.StatusBadRequest)
				return
			}
			bodyHash = auth.BodyHash(buf)
			r.Body = io.NopCloser(bytes.NewReader(buf))
		}
		if err := auth.Verify(s.cfg.Token, ts, r.Method, r.URL.Path, bodyHash, sig, time.Now()); err != nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	si := s.sysinfo()
	fmt.Fprintf(w, `<!doctype html><meta charset=utf-8><title>bridge runner</title>
<style>body{font:14px/1.6 ui-monospace,monospace;margin:40px;max-width:720px;color:#222}
code{background:#f4f4f4;padding:2px 6px;border-radius:4px}b{color:#0a7}
table{border-collapse:collapse}td{padding:2px 14px 2px 0}td:first-child{color:#666}</style>
<h2>bridge runner <b>up</b></h2>
<p>后端名：<code>%s</code>　并发上限：<code>%d</code>　会话上限：<code>%d</code>　运行时长：<code>%s</code></p>
<table>
<tr><td>内存</td><td>可用 <b>%d</b> / %d MB（已用 %s%%）</td></tr>
<tr><td>Swap</td><td>已用 <b>%d</b> / %d MB</td></tr>
<tr><td>负载</td><td><b>%.2f</b> %.2f %.2f（%d 核）</td></tr>
<tr><td>磁盘 %s</td><td><b>%d</b> / %d MB（已用 %s%%）</td></tr>
<tr><td>进程</td><td>%d</td></tr>
</table>
<p>该端点仅接受 HMAC 签名请求：健康检查 <code>/v1/health</code>，主机画像 <code>/v1/sysinfo</code>，进程表 <code>/v1/procs</code>，终止进程 <code>POST /v1/kill</code>。</p>`,
		s.cfg.Name, s.cfg.MaxJobs, s.cfg.MaxSessions, time.Since(s.started).Truncate(time.Second),
		si.MemAvailM, si.MemTotalM, fmtPct(si.MemUsedP),
		si.SwapUsedM, si.SwapTotal,
		si.Load1, si.Load5, si.Load15, si.CPU,
		si.DiskPath, si.DiskUsed, si.DiskTotal, fmtPct(si.DiskUsedP),
		si.Procs)
}

// fmtPct 避免把 12.000000000000002 这种浮点噪声写进页面。
func fmtPct(v float64) string {
	return strconv.FormatFloat(v, 'f', 1, 64)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{
		"ok":             true,
		"name":           s.cfg.Name,
		"uptime_s":       int(time.Since(s.started).Seconds()),
		"active":         atomic.LoadInt64(&s.active),
		"max_jobs":       s.cfg.MaxJobs,
		"sessions":       atomic.LoadInt64(&s.sessions),
		"max_sessions":   s.cfg.MaxSessions,
		"session_idle_s": int(s.cfg.SessionIdle.Seconds()),
		"session":        s.cfg.AllowSession,
		"host":           hostname(),
	})
}

func hostname() string {
	h, _ := os.Hostname()
	return h
}

// resolvePath 校验并规范化 cwd，越界直接拒绝。
func (s *Server) resolvePath(p string) (string, error) {
	if p == "" {
		p = "/work"
	}
	if !filepath.IsAbs(p) {
		return "", errors.New("path must be absolute")
	}
	clean := filepath.Clean(p)
	if len(s.cfg.AllowedRoots) == 0 {
		return clean, nil
	}
	for _, root := range s.cfg.AllowedRoots {
		if clean == root || strings.HasPrefix(clean, root+string(os.PathSeparator)) {
			return clean, nil
		}
	}
	return "", fmt.Errorf("path outside allowed roots: %s", clean)
}

// acquire 拿并发槽位，带上下文取消，避免排队请求无限堆积。
func (s *Server) acquire(ctx context.Context) error {
	select {
	case s.sem <- struct{}{}:
		atomic.AddInt64(&s.active, 1)
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Server) release() {
	<-s.sem
	atomic.AddInt64(&s.active, -1)
}

// acquireSession 拿会话槽位。会话是长驻的，不能和一次性任务共享信号量：
// 4 个空闲 pi 会话会把 max-jobs 占满，导致新会话永远被判「饱和」而降级到本地。
func (s *Server) acquireSession(ctx context.Context) error {
	select {
	case s.ssem <- struct{}{}:
		atomic.AddInt64(&s.sessions, 1)
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Server) releaseSession() {
	<-s.ssem
	atomic.AddInt64(&s.sessions, -1)
}

func logf(format string, args ...any) { log.Printf(format, args...) }

// writeJSON 统一 JSON 响应写出，编码失败时不再重复写头。
func writeJSON(w http.ResponseWriter, v any) {
	_ = json.NewEncoder(w).Encode(v)
}
