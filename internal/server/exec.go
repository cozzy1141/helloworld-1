package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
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

// emitData 转发一段输出；超过 max 后丢弃并置截断标记。
// 丢弃时仍然向调用方报告"已写满"，避免 io.Copy 因短写中断。
func (e *emitter) emitData(kind string, p []byte) {
	if atomic.LoadInt64(&e.n) >= e.max {
		e.truncated.Store(true)
		return
	}
	remaining := e.max - atomic.LoadInt64(&e.n)
	if int64(len(p)) > remaining {
		p = p[:remaining]
		e.truncated.Store(true)
	}
	atomic.AddInt64(&e.n, int64(len(p)))
	e.emit(execEvent{T: kind, D: base64.StdEncoding.EncodeToString(p)})
}

// dataWriter 把 io.Copy 的写入导向 emitter。
type dataWriter struct {
	e    *emitter
	kind string
}

func (d dataWriter) Write(p []byte) (int, error) {
	n := len(p)
	d.e.emitData(d.kind, p)
	return n, nil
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

	cmd := exec.Command(req.Argv[0], req.Argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = buildEnv(req.Env)
	// 独立进程组：超时能连子孙一起收掉，避免 Playwright / npm 留下孤儿进程。
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		em.emit(execEvent{T: "exit", Code: -1, Err: err.Error()})
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		em.emit(execEvent{T: "exit", Code: -1, Err: err.Error()})
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		em.emit(execEvent{T: "exit", Code: -1, Err: err.Error()})
		return
	}

	start := time.Now()
	if err := cmd.Start(); err != nil {
		em.emit(execEvent{T: "exit", Code: -1, Err: err.Error()})
		return
	}
	em.emit(execEvent{T: "meta", PID: cmd.Process.Pid, Cwd: cwd})

	if req.Stdin != "" {
		_, _ = io.WriteString(stdin, req.Stdin)
	}
	stdin.Close()

	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); io.Copy(dataWriter{em, "out"}, stdout) }()
	go func() { defer wg.Done(); io.Copy(dataWriter{em, "err"}, stderr) }()

	// 超时守卫：到点连同进程组一起 SIGKILL。
	killed := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			if cmd.Process != nil {
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			}
		case <-killed:
		}
	}()

	waitErr := cmd.Wait()
	close(killed)

	// 孙进程可能仍持有管道；给 2 秒宽限后强制关闭读取端，避免请求悬挂。
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		stdout.Close()
		stderr.Close()
		<-done
	}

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

// buildEnv 合并基础环境与请求环境；extra 中的键覆盖同名基础变量。
// 覆盖能力用于后端声明自定义 PATH（如容器内 node/pi 位于非标准路径）。
func buildEnv(extra map[string]string) []string {
	base := []string{
		"PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin",
		"HOME=/tmp",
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
	return out
}
