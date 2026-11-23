// Package pathrewrite 在 ACP JSON-RPC 流上做受控的路径前缀映射。
//
// 背景：bridge 的 path_map 只覆盖进程 cwd/Exec 的路径；ACP 消息体里的
// 绝对路径（session/new.cwd、fs/*.path、terminal.cwd、MCP command/args 等）
// 仍按字面发给远端。远端没有 /home/collin 时就会 "cwd 不存在/路径对不上"。
//
// 这里只改写**已知的路径字段**，不碰 content/prompt/text 等用户内容：
//
//	本地 → 远端：session/new.cwd、fs/read_text_file.path、terminal.cwd、
//	             additionalDirectories/workspaceFolders[].uri 等
//	远端 → 本地：同一组字段反向映射，让 codeg UI 看到本地拼写
//
// command/args 只在“整个字符串以映射前缀开头”时改写，避免把
// `echo /home/collin/x` 这类参数文本改坏。
package pathrewrite

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"sort"
	"strings"
	"sync"
)

// Pair 是一个前缀映射。
type Pair struct {
	From string
	To   string
}

// Mapper 是一组按最长前缀优先的映射。
type Mapper struct {
	pairs []Pair
}

// New 从 path_map 构造映射；reverse=true 时把本地→远端翻成远端→本地。
func New(pathMap map[string]string, reverse bool) *Mapper {
	m := &Mapper{}
	for from, to := range pathMap {
		from, to = cleanPrefix(from), cleanPrefix(to)
		if from == "" || to == "" || from == to {
			continue
		}
		if reverse {
			from, to = to, from
		}
		m.pairs = append(m.pairs, Pair{From: from, To: to})
	}
	sort.Slice(m.pairs, func(i, j int) bool {
		if len(m.pairs[i].From) != len(m.pairs[j].From) {
			return len(m.pairs[i].From) > len(m.pairs[j].From)
		}
		return m.pairs[i].From < m.pairs[j].From
	})
	return m
}

// Empty 报告是否有可用映射。
func (m *Mapper) Empty() bool { return m == nil || len(m.pairs) == 0 }

func cleanPrefix(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	if !strings.HasPrefix(s, "/") {
		return ""
	}
	s = strings.TrimRight(s, "/")
	if s == "" {
		return "/"
	}
	return s
}

// Path 改写一个普通绝对路径或 file:// URI；没有匹配时原样返回。
func (m *Mapper) Path(s string) (string, bool) {
	if m.Empty() || s == "" {
		return s, false
	}
	prefix := ""
	rest := s
	if strings.HasPrefix(s, "file://") {
		prefix = "file://"
		rest = strings.TrimPrefix(s, "file://")
	}
	for _, p := range m.pairs {
		if rest == p.From || strings.HasPrefix(rest, p.From+"/") {
			return prefix + p.To + strings.TrimPrefix(rest, p.From), true
		}
	}
	return s, false
}

// startsMapped 判断字符串本身是否以某个映射前缀开头（用于 command/args）。
func (m *Mapper) startsMapped(s string) bool {
	if m.Empty() || s == "" || strings.HasPrefix(s, "file://") {
		return false
	}
	for _, p := range m.pairs {
		if s == p.From || strings.HasPrefix(s, p.From+"/") {
			return true
		}
	}
	return false
}

// pathKey 是“值一定是路径”的键。
func pathKey(k string) bool {
	switch k {
	case "cwd", "path", "rootUri", "uri", "additionalDirectories",
		"workspaceFolders", "locations", "sessionDir", "transcriptPath":
		return true
	}
	return false
}

// RewriteLine 改写一行 JSON-RPC；非 JSON / 未变化时返回原字节。
func (m *Mapper) RewriteLine(line []byte) []byte {
	if m.Empty() {
		return line
	}
	body := line
	suffix := []byte{}
	if i := bytes.LastIndexByte(body, '\n'); i >= 0 {
		body, suffix = body[:i], body[i:]
	} else if i := bytes.LastIndexByte(body, '\r'); i >= 0 {
		body, suffix = body[:i], body[i:]
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || (trimmed[0] != '{' && trimmed[0] != '[') {
		return line
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return line
	}
	if !looksLikeRPC(v) {
		return line
	}
	nv, changed := m.walk(v, "")
	if !changed {
		return line
	}
	out, err := json.Marshal(nv)
	if err != nil {
		return line
	}
	return append(out, suffix...)
}

func looksLikeRPC(v any) bool {
	obj, ok := v.(map[string]any)
	if !ok {
		return false
	}
	_, hasRPC := obj["jsonrpc"]
	_, hasMethod := obj["method"]
	_, hasParams := obj["params"]
	_, hasResult := obj["result"]
	return hasRPC || hasMethod || (hasParams && (hasResult || obj["id"] != nil))
}

func (m *Mapper) walk(v any, key string) (any, bool) {
	switch x := v.(type) {
	case string:
		if s, ok := m.rewriteValue(x, key); ok {
			return s, true
		}
		return x, false
	case []any:
		changed := false
		for i := range x {
			nv, c := m.walk(x[i], key)
			x[i] = nv
			changed = changed || c
		}
		return x, changed
	case map[string]any:
		changed := false
		for k, val := range x {
			// 用户内容/展示文本一律不动，避免把 prompt 里的路径改掉。
			switch k {
			case "content", "prompt", "text", "message", "title", "description",
				"rawInput", "rawOutput", "env", "headers":
				continue
			}
			nv, c := m.walk(val, k)
			x[k] = nv
			changed = changed || c
		}
		return x, changed
	default:
		return v, false
	}
}

func (m *Mapper) rewriteValue(s, key string) (string, bool) {
	if pathKey(key) {
		return m.Path(s)
	}
	switch key {
	case "command", "args":
		if m.startsMapped(s) {
			return m.Path(s)
		}
	case "uri":
		return m.Path(s)
	}
	return s, false
}

// Reader 按行改写输入流（stdin：客户端 → 远端）。
type Reader struct {
	br      *bufio.Reader
	m       *Mapper
	pending []byte
	eof     bool
	// OnRawLine 在每行原始字节被改写/透传前调用（可为 nil）。
	// 调用方用它在不重新实现分帧的情况下拦截 ACP 消息（例如 resume 前
	// 的 session/new）。回调收到的是改写前的原始行，只读，不要修改。
	// Read 本身不持锁，回调阻塞只会延迟后续行的投递；回调 panic 会被
	// 捕获，绝不能打断输入泵。
	OnRawLine func([]byte)
	// Transform 在路径改写之后、行投递之前对整行再做一次改写（可为 nil）。
	// 例如把 session/new 里 MCP 服务的启动命令指到实际安装的 wrapper 路径。
	// 返回 nil 表示保持原行；panic 会被捕获，同样不打断输入泵。
	Transform func([]byte) []byte
}

// NewReader 包装 r；m 为空时仍可安全使用（原样透传）。
func NewReader(r io.Reader, m *Mapper) *Reader {
	return &Reader{br: bufio.NewReaderSize(r, 64<<10), m: m}
}

func (r *Reader) Read(p []byte) (int, error) {
	for len(r.pending) == 0 {
		if r.eof {
			return 0, io.EOF
		}
		line, err := r.br.ReadBytes('\n')
		if err != nil {
			r.eof = true
		}
		if len(line) > 0 {
			if r.OnRawLine != nil {
				func() {
					defer func() { _ = recover() }()
					r.OnRawLine(line)
				}()
			}
			if r.m != nil {
				line = r.m.RewriteLine(line)
			}
			if r.Transform != nil {
				func() {
					defer func() { _ = recover() }()
					if out := r.Transform(line); out != nil {
						line = out
					}
				}()
			}
			r.pending = line
		}
		if len(r.pending) == 0 && r.eof {
			return 0, io.EOF
		}
	}
	n := copy(p, r.pending)
	r.pending = r.pending[n:]
	return n, nil
}

// Writer 按行改写输出流（stdout：远端 → 客户端）。并发安全。
type Writer struct {
	mu   sync.Mutex
	w    io.Writer
	m    *Mapper
	part []byte
}

// NewWriter 包装 w；m 为空时原样透传。
func NewWriter(w io.Writer, m *Mapper) *Writer {
	return &Writer{w: w, m: m}
}

func (w *Writer) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.part = append(w.part, p...)
	for {
		i := bytes.IndexByte(w.part, '\n')
		if i < 0 {
			break
		}
		line := append([]byte(nil), w.part[:i+1]...)
		w.part = w.part[i+1:]
		if w.m != nil {
			line = w.m.RewriteLine(line)
		}
		if _, err := w.w.Write(line); err != nil {
			return len(p), err
		}
	}
	return len(p), nil
}

// Flush 把没有换行结尾的残余行写出并改写。
func (w *Writer) Flush() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.part) == 0 {
		return nil
	}
	line := w.part
	w.part = nil
	if w.m != nil {
		line = w.m.RewriteLine(line)
	}
	_, err := w.w.Write(line)
	return err
}
