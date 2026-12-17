// Package tasklog 记录一次性任务/远端会话的 trace 级生命周期。
//
// shim 日志和 CLI stderr 是"当下"的；任务结束后再问"那次 trace=xxxx 到底
// 落到哪个后端、远端 PID 多少、峰值 RSS 多少、为什么失败"就无从查起。
// 这里用追加式 JSONL（0600）保留一条可机读的历史：
//
//	phase=start  preflight 选中目标时写
//	phase=end    进程退出/失败时写；Read 会按 trace 合并成一条
//
// 只记录 basename（argv0/adapter），不记录完整 argv——远端 argv 里可能有 token。
package tasklog

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/fslock"
)

// DefaultPath 返回任务日志路径（BRIDGE_TASKS 可覆盖）。
func DefaultPath() string {
	if v := os.Getenv("BRIDGE_TASKS"); v != "" {
		return v
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return "/var/log/bridge/tasks.jsonl"
	}
	return filepath.Join(home, ".local", "state", "bridge", "tasks.jsonl")
}

// MaxBytes 是单文件轮转阈值；超过就把当前文件改名为 .1（只保留一代）。
var MaxBytes int64 = 8 << 20

// Record 是任务生命周期的两个阶段之一。
type Record struct {
	Phase   string `json:"phase"` // start | end
	Trace   string `json:"trace"`
	Kind    string `json:"kind"` // exec | acp
	Agent   string `json:"agent,omitempty"`
	Backend string `json:"backend,omitempty"`
	Mode    string `json:"mode,omitempty"` // local | remote
	Cwd     string `json:"cwd,omitempty"`
	Argv0   string `json:"argv0,omitempty"`
	Adapter string `json:"adapter,omitempty"`
	EstMB   int64  `json:"est_mb,omitempty"`
	Reason  string `json:"reason,omitempty"`
	// RejectedCode 是本次预检/决策里每个被拒后端的 waitReason 码
	//（与 Reason 自由文本并存；只追加字段，不改名）。
	RejectedCode map[string]string `json:"rejected_code,omitempty"`
	// LeaseRemainingS 是提交时 Colab 租约剩余秒数；-1/0 表示没有租约元数据。
	LeaseRemainingS int64  `json:"lease_remaining_s,omitempty"`
	QueuedMS        int64  `json:"queued_ms,omitempty"`
	StartedAt       int64  `json:"started_at,omitempty"`
	EndedAt         int64  `json:"ended_at,omitempty"`
	DurMS           int64  `json:"dur_ms,omitempty"`
	ExitCode        int    `json:"exit_code,omitempty"`
	Error           string `json:"error,omitempty"`
	ErrorCode       string `json:"error_code,omitempty"`
	// StderrTail 是远端进程最后一段 stderr（最多几 KB），用于 adapter 退出码
	// 为 0/无 ACP 错误但实际报错的场景（如 pi-acpinator 吞异常）。
	StderrTail   string `json:"stderr_tail,omitempty"`
	RemotePID    int    `json:"remote_pid,omitempty"`
	PeakRSSMB    int64  `json:"peak_rss_mb,omitempty"`
	Truncated    bool   `json:"truncated,omitempty"`
	FallbackFrom string `json:"fallback_from,omitempty"`
	// DispatchID/ReceiptID 是 A-v1 收据复用相位（Phase receipt-reuse）的字段：
	// 复用收据退出的那次运行不启动 agent，只有这两个字段能说明它复用了哪份完成。
	DispatchID string `json:"dispatch_id,omitempty"`
	ReceiptID  string `json:"receipt_id,omitempty"`
}

// Append 追加一条记录。并发写用 flock 串行化；写失败不应影响任务本身，
// 调用方可以忽略错误。
func Append(path string, rec Record) error {
	if path == "" {
		path = DefaultPath()
	}
	if rec.Trace == "" {
		return fmt.Errorf("tasklog: trace 不能为空")
	}
	if rec.Phase == "" {
		return fmt.Errorf("tasklog: phase 不能为空")
	}
	rec.Error = RedactSecrets(trim(rec.Error, 500))
	rec.Reason = RedactSecrets(rec.Reason)
	rec.StderrTail = TailText(RedactSecrets(rec.StderrTail), 4096)
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := fslock.Lock(lock, true); err != nil {
		return err
	}
	defer fslock.Unlock(lock)

	if st, err := os.Stat(path); err == nil && MaxBytes > 0 && st.Size() >= MaxBytes {
		_ = os.Remove(path + ".1")
		_ = os.Rename(path, path+".1")
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := f.Chmod(0o600); err != nil {
		return err
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	_, err = f.Write(append(raw, '\n'))
	return err
}

// Read 读取并合并任务记录。同一 trace 的 end 覆盖 start；只有 start 的记录
// 表示任务还在跑或进程被强杀（没有机会写 end）。按开始时间倒序，limit<=0
// 表示不限。
func Read(path string, limit int) ([]Record, error) {
	if path == "" {
		path = DefaultPath()
	}
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	byTrace := map[string]Record{}
	var order []string
	sc := bufio.NewScanner(strings.NewReader(string(raw)))
	sc.Buffer(make([]byte, 0, 64<<10), 4<<20)
	for sc.Scan() {
		var rec Record
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil || rec.Trace == "" {
			continue
		}
		old, ok := byTrace[rec.Trace]
		if !ok {
			order = append(order, rec.Trace)
			byTrace[rec.Trace] = rec
			continue
		}
		// 换端重试：上一次已经 end，这一次是新的 start。保留首次开始时间/
		// 排队耗时，其余上下文用新尝试覆盖（否则旧错误会粘到成功记录上）。
		if rec.Phase == "start" && old.Phase == "end" {
			if rec.StartedAt == 0 {
				rec.StartedAt = old.StartedAt
			}
			if rec.QueuedMS == 0 {
				rec.QueuedMS = old.QueuedMS
			}
			byTrace[rec.Trace] = rec
			continue
		}
		if rec.Phase == "end" || old.Phase != "end" {
			byTrace[rec.Trace] = merge(old, rec)
		}
	}
	out := make([]Record, 0, len(order))
	for _, tr := range order {
		out = append(out, byTrace[tr])
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].StartedAt > out[j].StartedAt
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

// merge 保留 start 里的上下文，用 end 的非零字段覆盖。
func merge(start, end Record) Record {
	out := start
	if end.Phase != "" {
		out.Phase = end.Phase
	}
	for _, v := range []struct {
		src *string
		dst *string
	}{
		{&end.Agent, &out.Agent}, {&end.Backend, &out.Backend}, {&end.Mode, &out.Mode},
		{&end.Cwd, &out.Cwd}, {&end.Argv0, &out.Argv0}, {&end.Adapter, &out.Adapter},
		{&end.Reason, &out.Reason}, {&end.Error, &out.Error}, {&end.StderrTail, &out.StderrTail},
		{&end.FallbackFrom, &out.FallbackFrom},
		{&end.ErrorCode, &out.ErrorCode},
		{&end.DispatchID, &out.DispatchID}, {&end.ReceiptID, &out.ReceiptID},
	} {
		if *v.src != "" {
			*v.dst = *v.src
		}
	}
	if end.EstMB != 0 {
		out.EstMB = end.EstMB
	}
	if end.LeaseRemainingS != 0 {
		out.LeaseRemainingS = end.LeaseRemainingS
	}
	if end.QueuedMS != 0 {
		out.QueuedMS = end.QueuedMS
	}
	if end.StartedAt != 0 {
		out.StartedAt = end.StartedAt
	}
	if end.EndedAt != 0 {
		out.EndedAt = end.EndedAt
	}
	if end.DurMS != 0 {
		out.DurMS = end.DurMS
	}
	if end.RemotePID != 0 {
		out.RemotePID = end.RemotePID
	}
	if end.PeakRSSMB > out.PeakRSSMB {
		out.PeakRSSMB = end.PeakRSSMB
	}
	if end.Phase == "end" {
		// end 是最终尝试的权威值：退出码/错误可以为空（成功），不能被
		// “非空才覆盖”的规则保留成上一次失败的值。
		out.ExitCode = end.ExitCode
		out.Error = end.Error
		out.ErrorCode = end.ErrorCode
		out.StderrTail = end.StderrTail
		out.Truncated = end.Truncated
		out.RemotePID = end.RemotePID
		out.PeakRSSMB = end.PeakRSSMB
		if end.DurMS > 0 {
			out.DurMS = end.DurMS
		}
		if end.EndedAt > 0 {
			out.EndedAt = end.EndedAt
		}
	}
	return out
}

func trim(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// NowMS 便于 CLI/测试统一时间单位。
func NowMS() int64 { return time.Now().UnixMilli() }

// TailBuffer 是固定上限的环形字节缓冲，只保留最近 max 字节。
// 用于把远端 stderr 的最后一段写进任务记录。
type TailBuffer struct {
	mu  sync.Mutex
	max int
	buf []byte
}

// NewTail 创建最多保留 max 字节的缓冲。
func NewTail(max int) *TailBuffer {
	if max <= 0 {
		max = 4096
	}
	return &TailBuffer{max: max}
}

// Write 实现 io.Writer。
func (t *TailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(p) >= t.max {
		t.buf = append(t.buf[:0], p[len(p)-t.max:]...)
		return len(p), nil
	}
	if len(t.buf)+len(p) > t.max {
		drop := len(t.buf) + len(p) - t.max
		t.buf = append(t.buf[:0], t.buf[drop:]...)
	}
	t.buf = append(t.buf, p...)
	return len(p), nil
}

// String 返回当前保留的内容。
func (t *TailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.buf)
}

// secretKV matches KEY=VALUE secrets in logs/stderr. Keep this central so
// every observability sink (tasklog, adapter stderr, sessionclient tails)
// desensitizes with the same rule.
var secretKV = regexp.MustCompile(`(?i)([A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|AUTH)[A-Z0-9_]*=)[^\s",\\]+`)

// HasSecretKV reports whether s contains a KEY=VALUE secret token.
func HasSecretKV(s string) bool {
	return secretKV.MatchString(s)
}

// RedactSecrets replaces KEY=VALUE secret values with <redacted>.
func RedactSecrets(s string) string {
	return secretKV.ReplaceAllString(s, "${1}<redacted>")
}

// TailText returns at most n trailing bytes of s.
func TailText(s string, n int) string {
	if n <= 0 || len(s) <= n {
		return s
	}
	return s[len(s)-n:]
}

// RedactingWriter redacts secrets before forwarding to dst. It buffers a
// trailing partial line so a secret split across Write calls (for example
// between WebSocket stderr frames) is still redacted as one KEY=VALUE token.
// Call Flush when the producer is done to emit a final unterminated line.
type RedactingWriter struct {
	mu  sync.Mutex
	dst io.Writer
	buf []byte
}

const maxRedactPending = 64 << 10

// NewRedactingWriter wraps dst. A nil dst discards output.
func NewRedactingWriter(dst io.Writer) *RedactingWriter {
	if dst == nil {
		dst = io.Discard
	}
	return &RedactingWriter{dst: dst}
}

func (w *RedactingWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(p) == 0 {
		return 0, nil
	}
	w.buf = append(w.buf, p...)
	chunk := w.buf
	if i := bytes.LastIndexByte(w.buf, '\n'); i >= 0 {
		chunk = w.buf[:i+1]
		w.buf = append([]byte(nil), w.buf[i+1:]...)
	} else if len(w.buf) >= maxRedactPending {
		chunk = w.buf
		w.buf = nil
	} else {
		return len(p), nil
	}
	_, err := io.WriteString(w.dst, RedactSecrets(string(chunk)))
	return len(p), err
}

// Flush emits any buffered partial line (redacted).
func (w *RedactingWriter) Flush() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.buf) == 0 {
		return nil
	}
	chunk := w.buf
	w.buf = nil
	_, err := io.WriteString(w.dst, RedactSecrets(string(chunk)))
	return err
}

// ClassifyStderr recognizes stable failure classes that are only visible in
// subprocess stderr/PATH diagnostics. Empty means "not a specific class".
func ClassifyStderr(text string) string {
	l := strings.ToLower(text)
	if strings.Contains(l, "model") &&
		(hasStandaloneCode(l, "503") || strings.Contains(l, "overloaded") ||
			strings.Contains(l, "service unavailable") || strings.Contains(l, "capacity")) {
		return "model_503"
	}
	if strings.Contains(l, "command not found") || strings.Contains(l, "executable file not found") {
		return "path_env"
	}
	if strings.Contains(l, "no such file or directory") {
		for _, mark := range []string{"env:", "path", "node", "python", "bun", "nvm", "executable", "shebang", "fork/exec"} {
			if strings.Contains(l, mark) {
				return "path_env"
			}
		}
	}
	if strings.Contains(l, "cannot find module") || strings.Contains(l, "module not found") {
		return "path_env"
	}
	return ""
}

func hasStandaloneCode(s, code string) bool {
	for from := 0; from+len(code) <= len(s); {
		i := strings.Index(s[from:], code)
		if i < 0 {
			return false
		}
		i += from
		end := i + len(code)
		leftOK := i == 0 || s[i-1] < '0' || s[i-1] > '9'
		rightOK := end == len(s) || s[end] < '0' || s[end] > '9'
		if leftOK && rightOK {
			return true
		}
		from = i + 1
	}
	return false
}
