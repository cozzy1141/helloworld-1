package server

// 工具结果 wire 侧截断（执行端，入输出环/上隧道之前）。
//
// 此前截断只发生在控制面：sessionclient resultcap 在 acp-remote pump
// 出口、transcriptz 在 session 同步落盘前——全文已经穿过隧道，流量已付。
// 本文件把截断前移到执行端 stdout 泵：session/update 的 tool_call /
// tool_call_update 行里超阈值的工具结果文本，替换为头+尾+
// [bridge-truncated sha256=… bytes=原长 omitted=… ref=artifact:…]，
// 全文按 sha256 落执行端 artifact 目录（zstd），可经 /v1/fs/file 取回。
//
// 语义护栏：
//   - 只改写工具结果字符串；非工具行、小结果、marker/smoke 行逐字节不变，
//     解析失败原样放行，绝不丢行（transcriptz.Processor 保证）。
//   - NoDedup：不做 repeat/delta 引用替代，每条结果自包含。
//   - 落盘侧不重复截：transcriptz 默认 MarkerTokens 认 [bridge-truncated
//     与控制面信封的 "bridge truncated"，二次 Process 幂等。
//   - 普通文本半行立即直通（交互流不等换行）；仅 '{' 起头的 JSON 半行缓冲。
//   - 单行超过 maxLine 仍未结束：原样放行并计数，内存有界优先于截断。
//
// env（默认开）：
//   BRIDGE_WIRE_TOOL_CAP=off|0|false|no|disabled  关闭（全直通）
//   BRIDGE_WIRE_TOOL_MAX_BYTES                    单字符串阈值，默认 16384
//                                                 （支持 KB/KiB/MB/MiB 后缀）
//   BRIDGE_WIRE_TOOL_MAX_LINE_BYTES               单行缓冲上限，默认 32MiB
//   BRIDGE_WIRE_TOOL_ARTIFACT_DIR                 全文落盘根，默认
//                                                 $BRIDGE_SESSION_TMP 或 $TMPDIR
//                                                 下 bridge-wire-artifacts/<session>

import (
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/stickland1101/bridge/internal/transcriptz"
)

const (
	defaultWireToolMaxBytes     = 16384
	defaultWireToolMaxLineBytes = 32 << 20
)

type wireCapper struct {
	proc     *transcriptz.Processor
	pending  []byte // 未拼完的 JSON 行
	maxLine  int
	overflow int64 // 超 maxLine 原样放行的行数
}

func wireToolCapEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_WIRE_TOOL_CAP"))) {
	case "off", "0", "false", "no", "disabled":
		return false
	}
	return true
}

func wireEnvPositiveInt(name string, def int) int {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		if n, ok := wireParseByteSize(v); ok && n > 0 {
			return n
		}
		logf("wirecap: invalid %s=%q, using default %d", name, v, def)
	}
	return def
}

// wireParseByteSize 与控制面 sessionclient.parseByteSize 同口径：
// 纯数字或 KB/KiB/MB/MiB 后缀（均按 1024 进位），避免同名 env
// 一边生效一边静默回默认。
func wireParseByteSize(s string) (int, bool) {
	s = strings.TrimSpace(strings.ToUpper(s))
	if s == "" {
		return 0, false
	}
	mult := 1
	for _, suf := range []struct {
		s string
		m int
	}{{"KIB", 1024}, {"KB", 1024}, {"MIB", 1024 * 1024}, {"MB", 1024 * 1024}} {
		if strings.HasSuffix(s, suf.s) {
			mult = suf.m
			s = strings.TrimSpace(strings.TrimSuffix(s, suf.s))
			break
		}
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 {
		return 0, false
	}
	return n * mult, true
}

// newWireCapper 按 env 构造；关闭或构造失败返回 nil（调用方全直通，
// 截断是流量优化，绝不能成为会话可用性的单点）。
func newWireCapper(sessionID string) *wireCapper {
	if !wireToolCapEnabled() {
		return nil
	}
	maxBytes := wireEnvPositiveInt("BRIDGE_WIRE_TOOL_MAX_BYTES", defaultWireToolMaxBytes)
	// 与控制面 resultcap 同进程/同 env 部署时取较小者，单旋钮不打架：
	// wire 先截到控制面阈值以内，控制面认标记跳过，不重复截。
	if v := strings.TrimSpace(os.Getenv("BRIDGE_ACP_TOOL_RESULT_MAX_BYTES")); v != "" {
		if acp, ok := wireParseByteSize(v); ok && acp > 0 && acp < maxBytes {
			maxBytes = acp
		}
	}
	source := "default:16384 traffic-landing-B user-order-20261224"
	if strings.TrimSpace(os.Getenv("BRIDGE_WIRE_TOOL_MAX_BYTES")) != "" {
		source = "env:BRIDGE_WIRE_TOOL_MAX_BYTES"
	}
	artifactDir := strings.TrimSpace(os.Getenv("BRIDGE_WIRE_TOOL_ARTIFACT_DIR"))
	if artifactDir == "" {
		// 会话临时目录优先（随租约清理），否则系统临时目录。
		base := strings.TrimSpace(os.Getenv("BRIDGE_SESSION_TMP"))
		if base == "" {
			base = os.TempDir()
		}
		artifactDir = filepath.Join(base, "bridge-wire-artifacts", wireSafeName(sessionID))
	}
	proc, err := transcriptz.NewProcessor(transcriptz.TruncateConfig{
		MaxBytes:       maxBytes,
		MaxBytesSource: source,
		ReviewAtBytes:  int64(maxBytes),
		ArtifactDir:    artifactDir,
		NoDedup:        true,
	})
	if err != nil {
		logf("wirecap: processor init failed session=%s err=%v (passthrough)", sessionID, err)
		return nil
	}
	return &wireCapper{
		proc:    proc,
		maxLine: wireEnvPositiveInt("BRIDGE_WIRE_TOOL_MAX_LINE_BYTES", defaultWireToolMaxLineBytes),
	}
}

func wireSafeName(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "session"
	}
	return b.String()
}

func (w *wireCapper) stats() transcriptz.TruncateStats {
	if w == nil || w.proc == nil {
		return transcriptz.TruncateStats{}
	}
	return w.proc.Stats()
}

// feed 吃一块 stdout，返回可入环字节。完整行逐行过 Processor；
// JSON 半行缓冲，普通文本半行直通。
func (w *wireCapper) feed(data []byte) []byte {
	if w == nil || len(data) == 0 {
		return data
	}
	w.pending = append(w.pending, data...)
	var out bytes.Buffer
	for {
		i := bytes.IndexByte(w.pending, '\n')
		if i < 0 {
			break
		}
		line := w.pending[:i+1]
		w.pending = w.pending[i+1:]
		out.Write(w.processLine(line))
	}
	if len(w.pending) > 0 {
		switch {
		case !wireJSONLineStart(w.pending):
			out.Write(w.pending)
			w.pending = w.pending[:0]
		case len(w.pending) > w.maxLine:
			// 异常长行：原样放行保内存有界；后续碎片非 JSON 起头直通，
			// 拼接后与原流逐字节一致，只是这一行不截断。
			w.overflow++
			logf("wirecap: line exceeds %d bytes, passthrough (overflow=%d)", w.maxLine, w.overflow)
			out.Write(w.pending)
			w.pending = w.pending[:0]
		}
	}
	return out.Bytes()
}

// flush 在 stdout EOF 时冲刷半行（过一遍 Processor 后原样/截断出），不丢尾。
func (w *wireCapper) flush() []byte {
	if w == nil || len(w.pending) == 0 {
		return nil
	}
	line := w.pending
	w.pending = nil
	return w.processLine(line)
}

func (w *wireCapper) processLine(line []byte) []byte {
	// \r\n：剥 \r 处理后补回，保持行尾形态。
	body, cr := line, ""
	if n := len(body); n >= 2 && body[n-2] == '\r' && body[n-1] == '\n' {
		body, cr = append(append([]byte(nil), body[:n-2]...), '\n'), "\r"
	}
	got, err := w.proc.ProcessLine(body)
	if err != nil {
		logf("wirecap: process line err=%v (passthrough %d bytes)", err, len(line))
		return line
	}
	if cr == "" {
		return got
	}
	if n := len(got); n > 0 && got[n-1] == '\n' {
		return append(append([]byte(nil), got[:n-1]...), '\r', '\n')
	}
	return append(got, '\r')
}

func wireJSONLineStart(b []byte) bool {
	for _, c := range b {
		switch c {
		case ' ', '\t', '\r':
			continue
		case '{':
			return true
		default:
			return false
		}
	}
	return false
}
