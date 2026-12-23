package sessionclient

// 工具结果回传面瘦身（隧道前）。
//
// 背景：relay/cloudflared 转录与工具回传突发 250-334MB/min。executor 上
// acp-remote 的 stdout 会经隧道回传控制面/模型，工具结果（文件读、命令输出、
// 图片 base64）是其中最大的一块。控制面侧已经做了落盘结算，本文件在回传
// **之前**再做一次有界化：
//
//   - 超过阈值的文本/图片工具结果：截断 + 摘要 + 落盘引用（原文完整写到
//     会话临时目录，摘要里带 sha256 与路径，可回取）；
//   - usage_update 高频小包：按“值变化 + 最小间隔”降频，首条、满额、回退
//     （新 turn）必发，其余最多每 interval 一条。心跳（proto.TypeHeartbeat）
//     不在这里，保持原节拍，判活信号不受影响。
//
// 解析失败、非目标类型一律不改写，绝不丢行。

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// defaultToolResultMaxBytes 是单个工具结果回传的默认上限（64KiB）。
	//
	// 依据（2026-12-23 执行端 3 个真实会话转录抽样）：toolResult 占转录
	// 72.5%（671KB/926KB），120 条工具结果里 6 条 ≥16KiB、1 条 ≥64KiB。
	// 64KiB 已约等于 16K tokens，单条工具结果再大对模型收益递减；按此
	// 默认值抽样中 119/120 条完全不受影响，只对最大的 1 条做截断+落盘。
	// BRIDGE_ACP_TOOL_RESULT_MAX_BYTES 可覆盖。
	defaultToolResultMaxBytes = 64 << 10
	// defaultUsageMinInterval 是 usage_update 的最小回传间隔：1s。
	// usage 是上下文占用表，不是判活信号；1s 足够 UI 平滑，又能把
	// token 级更新压到每秒一条。BRIDGE_ACP_USAGE_MIN_INTERVAL 可覆盖。
	defaultUsageMinInterval = time.Second
	// toolResultSpoolSubdir 是落盘原文在会话临时目录下的子目录。
	toolResultSpoolSubdir = "bridge-tool-results"
)

// resultCapConfig 是回传瘦身的可调参数（零值取默认）。
type resultCapConfig struct {
	MaxBytes         int
	SpoolDir         string
	UsageMinInterval time.Duration
	Now              func() time.Time
}

// resultCapConfigFromEnv 读取环境变量并补齐默认值。
func resultCapConfigFromEnv() resultCapConfig {
	cfg := resultCapConfig{
		MaxBytes:         defaultToolResultMaxBytes,
		UsageMinInterval: defaultUsageMinInterval,
	}
	if v := strings.TrimSpace(os.Getenv("BRIDGE_ACP_TOOL_RESULT_MAX_BYTES")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			cfg.MaxBytes = n
		}
	}
	if v := strings.TrimSpace(os.Getenv("BRIDGE_ACP_USAGE_MIN_INTERVAL")); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d >= 0 {
			cfg.UsageMinInterval = d
		}
	}
	cfg.SpoolDir = defaultToolResultSpoolDir()
	return cfg
}

// defaultToolResultSpoolDir 选原文落盘目录：
// 显式 BRIDGE_ACP_TOOL_SPOOL_DIR > 会话专属临时目录（BRIDGE_SESSION_TMP，
// 随租约清理）> 系统临时目录。
func defaultToolResultSpoolDir() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_ACP_TOOL_SPOOL_DIR")); v != "" {
		return v
	}
	base := strings.TrimSpace(os.Getenv("BRIDGE_SESSION_TMP"))
	if base == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, toolResultSpoolSubdir)
}

func (c resultCapConfig) withDefaults() resultCapConfig {
	if c.MaxBytes <= 0 {
		c.MaxBytes = defaultToolResultMaxBytes
	}
	if c.SpoolDir == "" {
		c.SpoolDir = defaultToolResultSpoolDir()
	}
	if c.UsageMinInterval < 0 {
		c.UsageMinInterval = 0
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	return c
}

// resultCapper 对单行 update 做有界化；状态只有落盘序号。
type resultCapper struct {
	cfg resultCapConfig
	seq uint64
}

func newResultCapper(cfg resultCapConfig) *resultCapper {
	return &resultCapper{cfg: cfg.withDefaults()}
}

// capUpdate 原地瘦身 upd 的 content / rawOutput，返回是否有改动。
// 只处理工具结果字段：rawInput（请求）不动。
func (c *resultCapper) capUpdate(upd map[string]json.RawMessage) bool {
	if c == nil || upd == nil {
		return false
	}
	changed := false

	if raw, ok := upd["content"]; ok {
		var items []json.RawMessage
		if json.Unmarshal(raw, &items) == nil {
			out := make([]json.RawMessage, 0, len(items))
			for _, it := range items {
				nit, itemChanged := c.capContentItem(it)
				if itemChanged {
					changed = true
				}
				out = append(out, nit)
			}
			if changed {
				if b, err := json.Marshal(out); err == nil {
					upd["content"] = b
				}
			}
		}
	}

	if raw, ok := upd["rawOutput"]; ok && len(raw) > c.cfg.MaxBytes {
		if s, isStr := rawString(upd, "rawOutput"); isStr {
			upd["rawOutput"] = mustMarshal(c.capText("raw_output", s))
			changed = true
		} else {
			// 结构化 rawOutput：原文整体落盘，字段换成摘要字符串。
			path, sha, n := c.spool("raw_output", raw, "json")
			summary := fmt.Sprintf("[truncated raw_output: original=%dB sha256=%s spool=%s]", n, sha, path)
			upd["rawOutput"] = mustMarshal(summary)
			changed = true
		}
	}
	return changed
}

// capContentItem 处理单个 content 条目：text / content.text / image。
func (c *resultCapper) capContentItem(item json.RawMessage) (json.RawMessage, bool) {
	var m map[string]json.RawMessage
	if json.Unmarshal(item, &m) != nil {
		return item, false
	}
	typ, _ := rawString(m, "type")
	switch typ {
	case "text":
		text, ok := rawString(m, "text")
		if !ok || len(text) <= c.cfg.MaxBytes {
			return item, false
		}
		m["text"] = mustMarshal(c.capText("text", text))
	case "content":
		var inner map[string]json.RawMessage
		if json.Unmarshal(m["content"], &inner) != nil {
			return item, false
		}
		ityp, _ := rawString(inner, "type")
		if ityp != "text" {
			return item, false
		}
		text, ok := rawString(inner, "text")
		if !ok || len(text) <= c.cfg.MaxBytes {
			return item, false
		}
		inner["text"] = mustMarshal(c.capText("text", text))
		b, err := json.Marshal(inner)
		if err != nil {
			return item, false
		}
		m["content"] = b
	case "image":
		data, ok := rawString(m, "data")
		if !ok || len(data) <= c.cfg.MaxBytes {
			return item, false
		}
		mime, _ := rawString(m, "mimeType")
		// 尽量按二进制落盘（可回取原图）；base64 非法时原样落 .b64。
		ext := "bin"
		payload := []byte(data)
		if dec, err := base64.StdEncoding.DecodeString(data); err == nil {
			payload = dec
		} else {
			ext = "b64"
		}
		path, sha, n := c.spool("image", payload, ext)
		summary := fmt.Sprintf("[image omitted: mime=%s original=%dB sha256=%s spool=%s]", mime, n, sha, path)
		return mustMarshal(map[string]any{"type": "text", "text": summary}), true
	default:
		return item, false
	}
	b, err := json.Marshal(m)
	if err != nil {
		return item, false
	}
	return b, true
}

// capText 截断 s 并生成“头+摘要+尾”：摘要带原始字节数、sha256、落盘路径。
// 总长度不超过 cfg.MaxBytes（极端小阈值时至少保留摘要）。
func (c *resultCapper) capText(kind, s string) string {
	if len(s) <= c.cfg.MaxBytes {
		return s
	}
	path, sha, n := c.spool(kind, []byte(s), "txt")
	marker := fmt.Sprintf("\n...[bridge truncated: kind=%s original=%dB sha256=%s spool=%s]...\n", kind, n, sha, path)
	budget := c.cfg.MaxBytes - len(marker)
	if budget < 64 {
		return marker
	}
	head := budget * 3 / 5
	tail := budget - head
	return clipUTF8Head(s, head) + marker + clipUTF8Tail(s, tail)
}

// spool 把原文写到磁盘并返回路径/摘要/字节数；失败时 path 为空但
// sha256 与长度仍然可用（调用方照常截断，绝不因落盘失败而阻塞回传）。
func (c *resultCapper) spool(kind string, data []byte, ext string) (path, sha string, n int) {
	sum := sha256.Sum256(data)
	sha = hex.EncodeToString(sum[:])
	n = len(data)
	dir := c.cfg.SpoolDir
	if dir == "" {
		return "", sha, n
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", sha, n
	}
	c.seq++
	name := fmt.Sprintf("%s-%s-%d.%s", safeSpoolName(kind), sha[:16], c.seq, ext)
	full := filepath.Join(dir, name)
	if err := os.WriteFile(full, data, 0o600); err != nil {
		return "", sha, n
	}
	return full, sha, n
}

// safeSpoolName 只保留文件名安全字符。
func safeSpoolName(s string) string {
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
		return "result"
	}
	return b.String()
}

// clipUTF8Head 取前 n 字节（不切断多字节字符）。
func clipUTF8Head(s string, n int) string {
	if n <= 0 {
		return ""
	}
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// clipUTF8Tail 取后 n 字节（不切断多字节字符）。
func clipUTF8Tail(s string, n int) string {
	if n <= 0 || len(s) <= n {
		if n <= 0 {
			return ""
		}
		return s
	}
	i := len(s) - n
	for i < len(s) && !utf8.RuneStart(s[i]) {
		i++
	}
	return s[i:]
}

func mustMarshal(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		return json.RawMessage(`""`)
	}
	return b
}

// --- usage_update 降频 ---

type usageSeen struct {
	used, size int64
	at         time.Time // 上次实际回传的时间；未回传时不推进
}

// usageThrottle 按“值变化 + 最小间隔”保留 usage_update。
type usageThrottle struct {
	min  time.Duration
	now  func() time.Time
	last map[string]usageSeen
}

func newUsageThrottle(cfg resultCapConfig) *usageThrottle {
	return &usageThrottle{min: cfg.UsageMinInterval, now: cfg.Now, last: make(map[string]usageSeen)}
}

// keep 返回这一条 usage_update 是否回传。首条、回退（新 turn）、
// 首次满额必发；其余同值丢弃、不同值最多每 min 一条。
func (u *usageThrottle) keep(key string, used, size int64) bool {
	if u == nil || u.min < 0 {
		return true
	}
	now := u.now()
	st, ok := u.last[key]
	emit := !ok
	if ok {
		switch {
		case used == st.used && size == st.size:
			return false
		case used < st.used: // 新 turn / 上下文重置
			emit = true
		case size > 0 && used >= size && st.used < size: // 首次满额
			emit = true
		case now.Sub(st.at) >= u.min:
			emit = true
		}
	}
	if len(u.last) > 256 && !ok { // 防 map 无界（会话 id 异常多时）
		u.last = make(map[string]usageSeen)
	}
	st.used, st.size = used, size
	if emit {
		st.at = now
	}
	u.last[key] = st
	return emit
}

// usageValues 取 usage_update 的 used/size（缺失时为 0）。
func usageValues(upd map[string]json.RawMessage) (used, size int64) {
	for k, dst := range map[string]*int64{"used": &used, "size": &size} {
		if raw, ok := upd[k]; ok {
			var v float64
			if json.Unmarshal(raw, &v) == nil {
				*dst = int64(v)
			}
		}
	}
	return used, size
}
