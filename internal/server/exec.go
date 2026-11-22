package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// execReq 是一次性任务请求。
type execReq struct {
	Argv     []string          `json:"argv"`
	Cwd      string            `json:"cwd"`
	Env      map[string]string `json:"env"`
	TimeoutS int               `json:"timeout_s"`
	Stdin    string            `json:"stdin"` // 明文，仅用于短输入
}

// execEvent 是流式返回的事件（NDJSON，一行一个）。
type execEvent struct {
	T         string `json:"t"` // meta | out | err | exit
	PID       int    `json:"pid,omitempty"`
	Cwd       string `json:"cwd,omitempty"`
	D         string `json:"d,omitempty"` // base64 数据
	Code      int    `json:"code,omitempty"`
	DurMS     int64  `json:"dur_ms,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	Err       string `json:"error,omitempty"`
}

// emitter 串行化 NDJSON 写入，并统一做输出总量截断。
//
// 之所以把锁放在这里而不是各自 writer 里：stdout/stderr 两个 goroutine
// 会并发写同一个 http.ResponseWriter，JSON 编码必须原子，
// 否则会出现两行粘连的坏帧。
type emitter struct {
	mu        sync.Mutex
	enc       *json.Encoder
	flusher   http.Flusher
	n         int64
	max       int64
	truncated atomic.Bool
}

func (e *emitter) emit(ev execEvent) {
	e.mu.Lock()
	defer e.mu.Unlock()
	_ = e.enc.Encode(ev)
	if e.flusher != nil {
		e.flusher.Flush()
	}
}

// emitData 转发一段输出；累计超过 max 后丢弃并置截断标记。
// 计数与写出在同一把锁里，stdout/stderr 并发时上限也是精确的。
func (e *emitter) emitData(kind string, p []byte) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if remaining := e.max - e.n; int64(len(p)) > remaining {
		e.truncated.Store(true)
		if remaining <= 0 {
			return
		}
		p = p[:remaining]
	}
	e.n += int64(len(p))
	_ = e.enc.Encode(execEvent{T: kind, D: base64.StdEncoding.EncodeToString(p)})
	if e.flusher != nil {
		e.flusher.Flush()
	}
}

func (s *Server) handleExec(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if s.cfg.ReadOnly {
		http.Error(w, "read-only backend", http.StatusForbidden)
		return
	}
	var req execReq
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		http.Error(w, "bad json", http.StatusBadRequest)
		return
	}
	if len(req.Argv) == 0 {
		http.Error(w, "argv required", http.StatusBadRequest)
		return
	}
	cwd, err := s.resolvePath(req.Cwd)
	if err != nil {
		http.Error(w, err.Error(), http.StatusForbidden)
		return
	}
	if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
		http.Error(w, "cwd not a directory", http.StatusBadRequest)
		return
	}

	timeout := s.cfg.JobTimeout
	if req.TimeoutS > 0 {
		timeout = time.Duration(req.TimeoutS) * time.Second
	}

	ctx, cancel := context.WithTimeout(r.Context(), timeout)
	defer cancel()

	if err := s.acquire(ctx); err != nil {
		http.Error(w, "busy", http.StatusServiceUnavailable)
		return
	}
	defer s.release()

	flusher, _ := w.(http.Flusher)
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	em := &emitter{enc: json.NewEncoder(w), flusher: flusher, max: s.cfg.MaxOutput}

	start := time.Now()
	p, err := startProc(req.Argv, cwd, buildEnvHome(s.cfg.ChildHome, req.Env, s.cfg.EnvPassthrough...))
	if err != nil {
		em.emit(execEvent{T: "exit", Code: -1, Err: err.Error()})
		return
	}
	em.emit(execEvent{T: "meta", PID: p.pid, Cwd: cwd})

	// 先起读协程再喂 stdin，且 stdin 单独一个协程：子进程在读完输入之前就
	// 开始大量输出时，同步写 stdin 会和满了的输出管道互相等死。
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); pumpPipe(p.stdout, func(b []byte) { em.emitData("out", b) }) }()
	go func() { defer wg.Done(); pumpPipe(p.stderr, func(b []byte) { em.emitData("err", b) }) }()
	go func() {
		if req.Stdin != "" {
			_, _ = io.WriteString(p.stdin, req.Stdin)
		}
		p.stdin.Close()
	}()

	// 超时/客户端断开守卫：到点连同进程组一起 SIGKILL。
	exited := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = syscall.Kill(-p.pid, syscall.SIGKILL)
		case <-exited:
		}
	}()

	waitErr := p.cmd.Wait()
	close(exited)
	// 输出读到 EOF 才算完——进程退出不代表管道里的数据已经读走。
	// 孙进程仍握着管道时由 expireAfterExit 设的期限兜底，请求不会悬挂。
	p.expireAfterExit()
	wg.Wait()
	_ = p.stdin.Close() // 子进程不读 stdin 就退出时，叫醒还卡在写上的协程

	code := exitCode(waitErr)
	if ctx.Err() == context.DeadlineExceeded {
		code = 124 // 与 GNU timeout 对齐，便于上层统一判断
	}
	em.emit(execEvent{
		T:         "exit",
		Code:      code,
		DurMS:     time.Since(start).Milliseconds(),
		Truncated: em.truncated.Load(),
	})

	// 部分链路（容器前置代理 / 免费层出口）会在最后一块数据紧贴关闭时丢掉它：
	// 客户端看到的输出少了尾巴，退出码却正常。收尾时多握一会儿连接，
	// 让最后一帧有时间穿过代理。默认 0 保持原行为。
	if s.cfg.ExecLinger > 0 {
		if flusher != nil {
			flusher.Flush()
		}
		time.Sleep(s.cfg.ExecLinger)
	}
}

// piAgentDir 返回执行端 pi 的配置目录。
//
// 必须与 shim 的同步目标保持一致：cmd/bridge/shim.go 的 ensurePiAuth 默认把
// auth.json/models.json 推到 /tmp/.pi/agent，internal/sessionfile 的远端
// sessions 根也固定为 /tmp/.pi/agent/sessions。-child-home 只改变 HOME
// （claude 的 --resume/auth 需要持久 HOME），不能让 pi 的配置目录跟着漂移：
// 否则 pi 会在空 provider 注册表下以 "No API key found..." 拒绝每一轮，而
// pi-acp 会把它翻译成 authRequired，面板显示成「需要重新登录」。
//
// 需要自定义时两端都设置 BRIDGE_REMOTE_AGENT_DIR。
func piAgentDir() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REMOTE_AGENT_DIR")); v != "" {
		return v
	}
	return "/tmp/.pi/agent"
}

// buildEnv 合并基础环境与请求环境；extra 中的键覆盖同名基础变量。
// 覆盖能力用于后端声明自定义 PATH（如容器内 node/pi 位于非标准路径）。
// HOME 固定为 /tmp：容器/沙箱里通常只有 /tmp 可写，pi 的认证与会话文件都放那里。
func buildEnv(extra map[string]string) []string { return buildEnvHome("/tmp", extra) }

// buildEnvHome 是 buildEnv 的指定 HOME 版本：执行端可以用 -child-home 把
// 子进程的 HOME 指到别处（测试隔离、或工作区在持久盘上的部署）。
// 注意 HOME 只影响 claude 等需要持久 HOME 的 agent；pi 的配置/会话目录由
// PI_CODING_AGENT_DIR 固定（见 piAgentDir），与 shim 的同步路径保持一致。
func buildEnvHome(home string, extra map[string]string, passthrough ...string) []string {
	if home == "" {
		home = "/tmp"
	}
	piDir := piAgentDir()
	base := []string{
		"PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin",
		"HOME=" + home,
		// 固定 pi 的配置/会话目录；不随 -child-home 漂移。extra 可覆盖。
		"PI_CODING_AGENT_DIR=" + piDir,
		"PI_CODING_AGENT_SESSION_DIR=" + strings.TrimRight(piDir, "/") + "/sessions",
		"LANG=C.UTF-8",
		"TMPDIR=/tmp",
		"PYTHONUNBUFFERED=1",
		"PYTHONDONTWRITEBYTECODE=1",
		"NODE_OPTIONS=--max-old-space-size=4096",
	}
	out := make([]string, 0, len(base)+len(extra))
	for _, kv := range base {
		k, _, _ := strings.Cut(kv, "=")
		if _, overridden := extra[k]; overridden {
			continue
		}
		out = append(out, kv)
	}
	for k, v := range extra {
		if k != "" {
			out = append(out, k+"="+v)
		}
	}
	// 透传：extra 显式给的值优先；否则从 serve 自身环境取。
	for _, name := range passthrough {
		if name == "" {
			continue
		}
		if _, overridden := extra[name]; overridden {
			continue
		}
		v, ok := os.LookupEnv(name)
		if !ok || v == "" {
			continue
		}
		for i, kv := range out {
			if strings.HasPrefix(kv, name+"=") {
				out = append(out[:i], out[i+1:]...)
				break
			}
		}
		out = append(out, name+"="+v)
	}
	return out
}
