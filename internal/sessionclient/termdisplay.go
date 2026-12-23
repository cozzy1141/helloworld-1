package sessionclient

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/stickland1101/bridge/internal/metrics"
)

// 终端工具调用显示归一化（acp-remote sessionclient pump）。
//
// 背景：pi-remote / qoder-cn-remote 按 Zed 约定发 bash 工具调用，
// tool_call 的 content 是 {type:"terminal",terminalId:<id>}，输出只走
// _meta.terminal_output 分片 + _meta.terminal_exit，从不发 content 文本。
// codeg 服务端把 terminal content 拍平成 "[Terminal: <id>]"，时间线不
// 渲染 _meta.terminal_output，于是只剩占位符、看不到命令与输出。
//
// 本变换在 pump.readLoop 写出下游之前做显示归一化，一次覆盖所有 remote
// 适配器（厂商适配器 qoder 改不了、pi-acp 本刀不动）：
//   - tool_call：删 terminal content 项；kind=execute 且 rawInput
//     缺失/为空对象且 title 非空时，合成 rawInput={"command":title}。
//   - tool_call_update：累积 _meta.terminal_output.data；最终状态或增长
//     ≥2048 字节时注入 content=[{type:"content",content:{type:"text",
//     text:<累积全文>}}]；最终状态且 rawOutput 缺失时置 rawOutput=<累积全文>；
//     _meta 原样保留。已有文本 content 的更新不覆盖其 content。
//
// 安全约束：按行缓冲跨 WS 帧拼行（只对以 '{' 起头的行缓冲，普通文本/
// TUI 输出无换行也直通，避免拖慢 shim 的交互流）；非 JSON 行、非
// session/update 行、解析失败一律原样透传，绝不丢行、绝不改顺序。

const (
	// termDisplayMaxLine 单行缓冲上限：超过则原样冲刷，防止无换行
	// 的异常流把内存吃光（正常 NDJSON 行远小于此）。它是缓冲策略，
	// 不是内容帽：冲刷时字节原样全部写出，不丢不截。
	termDisplayMaxLine = 16 << 20
)

// ByteLimit 是一个带来源与复审触发的字节阈值。
//
// Bytes<=0 表示不限/关闭：代码里不写估算帽，只有运维显式给出实测值时才生效。
// Source 记录数字从哪来（env/配置/实测），ReviewAt 是复审触发点（0=不触发）。
type ByteLimit struct {
	Bytes    int64
	Source   string
	ReviewAt int64
}

func (l ByteLimit) Unlimited() bool { return l.Bytes <= 0 }

// ReviewDue 报告实测值是否已到复审触发点。
func (l ByteLimit) ReviewDue(measured int64) bool {
	return l.ReviewAt > 0 && measured >= l.ReviewAt
}

func (l ByteLimit) String() string {
	if l.Unlimited() {
		return "0=unlimited"
	}
	return fmt.Sprintf("%d source=%q review_at=%d", l.Bytes, l.Source, l.ReviewAt)
}

// TermDisplayPolicy 约束 tool_call_update 显示回传面。
//
// MaxInjectBytes: 单次注入文本阈值（头+尾+省略计数），0=不限。
// BreakerBytes: 实测熔断阈值，0=关。到点后该 tool 只发一次有界摘要，
// 后续只计省略字节，不再灌入内容。
//
// 两个阈值默认都是 0：没有实测依据就不设帽。
type TermDisplayPolicy struct {
	MaxInjectBytes ByteLimit
	BreakerBytes   ByteLimit
}

// DefaultTermDisplayPolicy 返回 0=不限/关 的默认策略。
func DefaultTermDisplayPolicy() TermDisplayPolicy {
	return TermDisplayPolicy{
		MaxInjectBytes: ByteLimit{Source: "default:0=unlimited"},
		BreakerBytes:   ByteLimit{Source: "default:0=off"},
	}
}

// termCallState 是一个 toolCallId 的归一化状态。
type termCallState struct {
	out          []byte // 已保留的 terminal_output 文本（熔断后不再增长）
	total        int64  // 逻辑上收到的总字节（含熔断后的省略）
	sentLen      int    // 已注入内容的 out 偏移
	tripped      bool   // 实测熔断已打开
	sentSummary  bool   // 熔断摘要已发过
	omitted      int64  // 熔断后省略的字节
	lastSentHash string // 上一次注入文本的 sha256（同内容去重）
}

// add 把一段 terminal_output 数据累积进状态。breaker>0 时按实测字节
// 熔断：到点后保留已收内容，后续只记 total/omitted，不再增长内存。
func (s *termCallState) add(data string, breaker int64) {
	if data == "" {
		return
	}
	s.total += int64(len(data))
	if s.tripped {
		s.omitted += int64(len(data))
		return
	}
	s.out = append(s.out, data...)
	if breaker > 0 && int64(len(s.out)) >= breaker {
		s.tripped = true
	}
}

// fullText 返回完整逻辑文本：未熔断时是 out，熔断后是 out + 省略标注。
func (s *termCallState) fullText(rawFallback string, exitCode *int, status string) string {
	text := string(s.out)
	if text == "" {
		text = rawFallback
	}
	if exitCode != nil && (status == "completed" || status == "failed") &&
		!strings.Contains(text, "Command exited with code") &&
		!(*exitCode == 0 && status == "completed") {
		if text == "" {
			text = fmt.Sprintf("Command exited with code %d", *exitCode)
		} else {
			text += fmt.Sprintf("\n\nCommand exited with code %d", *exitCode)
		}
	}
	if s.tripped && s.omitted > 0 {
		text += fmt.Sprintf("\n[bridge-breaker omitted=%d total=%d]", s.omitted, s.total)
	}
	return text
}

// termDisplay 是随 pump 生命周期存活的显示归一化器。
// 重连重放已被 pump 的 seq 去重挡在变换之外，故累积不会重复。
// 仅 readLoop 单 goroutine 调用（flush 在 Run 收尾时同 goroutine 调用）。
type termDisplay struct {
	pending      []byte // 未拼完的一行（无 '\n'）
	pendingUsage []byte // 被降频的最近一条 usage_update，等下一条非 usage 行/flush 补发
	calls        map[string]*termCallState
	finished     map[string]bool // 已最终注入过的 id：防重复注入（小标记）
	cap          *resultCapper   // 工具结果回传瘦身（见 resultcap.go）
	usage        *usageThrottle  // usage_update 降频
	policy       TermDisplayPolicy
}

func newTermDisplay() *termDisplay {
	return newTermDisplayWithPolicyAndConfig(resultCapConfigFromEnv(), DefaultTermDisplayPolicy())
}

func newTermDisplayWith(cfg resultCapConfig) *termDisplay {
	return newTermDisplayWithPolicyAndConfig(cfg, DefaultTermDisplayPolicy())
}

func newTermDisplayWithPolicy(p TermDisplayPolicy) *termDisplay {
	return newTermDisplayWithPolicyAndConfig(resultCapConfigFromEnv(), p)
}

// newTermDisplayWithPolicyAndConfig combines the S2 display policy with the
// tool-result capping/spool and usage-throttle knobs.
func newTermDisplayWithPolicyAndConfig(cfg resultCapConfig, p TermDisplayPolicy) *termDisplay {
	return &termDisplay{
		calls:    make(map[string]*termCallState),
		finished: make(map[string]bool),
		cap:      newResultCapper(cfg),
		usage:    newUsageThrottle(cfg.withDefaults()),
		policy:   p,
	}
}

// feed 接收一个 WS 帧的 stdout 数据，返回可写出的字节：完整行经变换后
// 输出；以 '{' 起头的半行缓冲等待后续帧；普通文本半行直通（保持交互流
// 的即时性，字节拼接后与原流一致）。
func (t *termDisplay) feed(data []byte) []byte {
	if len(data) == 0 {
		return nil
	}
	t.pending = append(t.pending, data...)
	var out bytes.Buffer
	for {
		i := bytes.IndexByte(t.pending, '\n')
		if i < 0 {
			break
		}
		rawLine := t.pending[:i] // 不含 '\n'，可能以 '\r' 结尾
		line := rawLine
		cr := ""
		if len(line) > 0 && line[len(line)-1] == '\r' {
			line = line[:len(line)-1]
			cr = "\r"
		}
		b, drop := t.transformLine(line)
		t.pending = t.pending[i+1:]
		if drop {
			continue
		}
		if t.pendingUsage != nil {
			out.Write(t.pendingUsage)
			out.WriteByte('\n')
			t.pendingUsage = nil
		}
		out.Write(b)
		out.WriteString(cr)
		out.WriteByte('\n')
	}
	if len(t.pending) > 0 && !isJSONLineStart(t.pending) {
		// 普通文本尾巴（日志/TUI）：不等换行，立即直通。
		out.Write(t.pending)
		t.pending = t.pending[:0]
	} else if len(t.pending) > termDisplayMaxLine {
		out.Write(t.pending)
		t.pending = t.pending[:0]
	}
	return out.Bytes()
}

// flush 冲刷未拼完的半行与被降频的最后一条 usage（原样），供会话收尾时绝不丢行。
func (t *termDisplay) flush() []byte {
	var b []byte
	if t.pendingUsage != nil {
		b = append(b, t.pendingUsage...)
		b = append(b, '\n')
		t.pendingUsage = nil
	}
	if len(t.pending) > 0 {
		b = append(b, t.pending...)
		t.pending = t.pending[:0]
	}
	return b
}

// toolCapMetricsLine 是接入现有指标的日志行；未启用时返回空（消费方
// 显示 UNKNOWN 而不是 0）。pump 收尾时写一行，dash 从任务日志采集。
func (t *termDisplay) toolCapMetricsLine() string {
	if t == nil || t.cap == nil {
		return ""
	}
	return t.cap.metrics.line()
}

func isJSONLineStart(b []byte) bool {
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

// transformLine 变换一整行（不含换行）；无需变换或解析失败时返回原行。
// drop=true 表示这一行按策略不回传（目前只有被降频的 usage_update）。
func (t *termDisplay) transformLine(line []byte) (out []byte, drop bool) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return line, false
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(trimmed, &top) != nil {
		return line, false
	}
	method, ok := rawString(top, "method")
	if !ok || method != "session/update" {
		return line, false
	}
	paramsRaw, ok := top["params"]
	if !ok {
		return line, false
	}
	var params map[string]json.RawMessage
	if json.Unmarshal(paramsRaw, &params) != nil {
		return line, false
	}
	updRaw, ok := params["update"]
	if !ok {
		return line, false
	}
	var upd map[string]json.RawMessage
	if json.Unmarshal(updRaw, &upd) != nil {
		return line, false
	}
	kind, ok := rawString(upd, "sessionUpdate")
	if !ok {
		return line, false
	}
	var changed bool
	switch kind {
	case "tool_call", "tool_call_update":
		// terminal_output 合成的展示文本归 TermDisplayPolicy 管；resultcap 只瘦身
		// 上游已有的工具结果 content/rawOutput，避免两套阈值对同一段文本重复设帽。
		_, hasTermOut := terminalOutputData(upd)
		_, hadContent := upd["content"]
		_, hadRawOut := upd["rawOutput"]
		if kind == "tool_call" {
			changed = t.transformToolCall(upd)
		} else {
			changed = t.transformToolCallUpdate(upd)
		}
		// 工具结果回传瘦身：超阈值结构化截断 + 全文 artifact（resultcap.go）。
		// terminal_output 合成的展示文本归 TermDisplayPolicy 管；这里只瘦身
		// 上游已有的工具结果 content/rawOutput，避免两套阈值重复设帽。
		sessionID, _ := rawString(params, "sessionId")
		if t.cap != nil && (!hasTermOut || hadContent || hadRawOut) && t.cap.capUpdate(sessionID, upd) {
			changed = true
		}
	case "usage_update":
		if t.usage != nil {
			used, size := usageValues(upd)
			key, _ := rawString(params, "sessionId")
			if !t.usage.keep(key, used, size) {
				// 降频：只留最近一条，等下一条非 usage 行/flush 补发，
				// 下游（含 TurnRetrier）仍能看到突发结束时的最后值。
				t.pendingUsage = append(t.pendingUsage[:0], line...)
				return nil, true
			}
			if t.pendingUsage != nil {
				b := append(append([]byte(nil), t.pendingUsage...), '\n')
				b = append(b, line...)
				t.pendingUsage = nil
				return b, false
			}
		}
		return line, false
	default:
		return line, false
	}
	if !changed {
		return line, false
	}
	updJSON, err := json.Marshal(upd)
	if err != nil {
		return line, false
	}
	params["update"] = updJSON
	paramsJSON, err := json.Marshal(params)
	if err != nil {
		return line, false
	}
	top["params"] = paramsJSON
	out, err = json.Marshal(top)
	if err != nil {
		return line, false
	}
	return out, false
}

func rawString(m map[string]json.RawMessage, key string) (string, bool) {
	raw, ok := m[key]
	if !ok {
		return "", false
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

// decodeContent 把 update.content 解析成条目数组；不是数组时 ok=false。
func decodeContent(upd map[string]json.RawMessage) ([]json.RawMessage, bool) {
	raw, ok := upd["content"]
	if !ok {
		return nil, false
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil {
		return nil, false
	}
	return items, true
}

// contentItemType 取 content 条目的 type 字段。
func contentItemType(item json.RawMessage) string {
	var v struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(item, &v)
	return v.Type
}

// contentItemText 取 content 条目携带的文本（若有）：
// {type:"text",text:…} 或 {type:"content",content:{type:"text",text:…}}。
func contentItemText(item json.RawMessage) (string, bool) {
	var v struct {
		Type    string  `json:"type"`
		Text    *string `json:"text"`
		Content *struct {
			Type string  `json:"type"`
			Text *string `json:"text"`
		} `json:"content"`
	}
	if json.Unmarshal(item, &v) != nil {
		return "", false
	}
	switch v.Type {
	case "text":
		if v.Text != nil {
			return *v.Text, true
		}
	case "content":
		if v.Content != nil && v.Content.Type == "text" && v.Content.Text != nil {
			return *v.Content.Text, true
		}
	}
	return "", false
}

// --- tool_call ---

func (t *termDisplay) transformToolCall(upd map[string]json.RawMessage) bool {
	changed := false
	// 以 tool_call 为新调用起点：同 id 复用视为新调用，状态重置。
	// 不在这里预建状态（无后续 update 的 id 不留条目），update 时懒建。
	if id, ok := rawString(upd, "toolCallId"); ok && id != "" {
		delete(t.calls, id)
		delete(t.finished, id)
	}
	// 删除 terminal content 项，其余保留；全删光则去掉 content 字段。
	if items, ok := decodeContent(upd); ok {
		kept := make([]json.RawMessage, 0, len(items))
		removed := false
		for _, it := range items {
			if contentItemType(it) == "terminal" {
				removed = true
				continue
			}
			kept = append(kept, it)
		}
		if removed {
			changed = true
			if len(kept) == 0 {
				delete(upd, "content")
			} else if b, err := json.Marshal(kept); err == nil {
				upd["content"] = b
			} else {
				changed = false
			}
		}
	}
	// kind=execute 且 rawInput 缺失/为空对象且 title 非空：合成 rawInput。
	if kind, _ := rawString(upd, "kind"); kind == "execute" && rawInputEmpty(upd) {
		if title, ok := rawString(upd, "title"); ok && title != "" {
			if b, err := json.Marshal(map[string]string{"command": title}); err == nil {
				upd["rawInput"] = b
				changed = true
			}
		}
	}
	return changed
}

// rawInputEmpty 判断 rawInput 是否缺失/null/空对象/空字符串。
func rawInputEmpty(upd map[string]json.RawMessage) bool {
	raw, ok := upd["rawInput"]
	if !ok {
		return true
	}
	s := strings.TrimSpace(string(raw))
	if s == "null" || s == `""` || s == "{}" {
		return true
	}
	// 空对象（可能带空白写成 { }）也算空。
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) == nil && len(m) == 0 {
		return true
	}
	return false
}

// --- tool_call_update ---

func (t *termDisplay) transformToolCallUpdate(upd map[string]json.RawMessage) bool {
	id, _ := rawString(upd, "toolCallId")
	status, _ := rawString(upd, "status")
	final := status == "completed" || status == "failed"

	// _meta.terminal_output.data / _meta.terminal_exit.exit_code。
	termOut, hasTermOut := terminalOutputData(upd)
	exitCode, hasExit := terminalExitCode(upd)

	// 已最终注入过的 id：重复的最终更新不重复注入；带新数据
	// 的更新按新调用处理（同条规则：清理后同 id 再来按新调用）。
	suppressInject := false
	var st *termCallState
	switch {
	case id == "":
		st = &termCallState{} // 无 id：按行无状态处理
	case t.finished[id]:
		if hasTermOut && termOut != "" {
			delete(t.finished, id)
			st = &termCallState{}
			t.calls[id] = st
		} else {
			suppressInject = true
			st = &termCallState{}
		}
	default:
		st = t.calls[id]
		if st == nil {
			st = &termCallState{}
			t.calls[id] = st
		}
	}
	if hasTermOut {
		was := st.tripped
		st.add(termOut, t.policy.BreakerBytes.Bytes)
		if !was && st.tripped {
			metrics.ToolResultBreakerTripped()
		}
	}

	changed := false

	// 已有文本 content 以已有为准，不覆盖、不注入。
	items, hasItems := decodeContent(upd)
	hasText := false
	if hasItems {
		for _, it := range items {
			if _, ok := contentItemText(it); ok {
				hasText = true
				break
			}
		}
	}

	// rawOutput（字符串形态）作为累积为空时的回退文本源。
	rawOutStr, rawOutIsStr := rawString(upd, "rawOutput")
	_, rawOutPresent := upd["rawOutput"]

	var exitPtr *int
	if hasExit {
		exitPtr = &exitCode
	}

	// 只回传尚未发送的增量：同一段全文只出现一次，重复片段用引用。
	// 熔断后只发一次有界摘要，之后只累计省略字节。
	injectText := ""
	switch {
	case suppressInject:
	case hasText:
		// 对端已有文本 content：视为已发送，不再重复。
		st.sentLen = len(st.out)
	case st.tripped:
		if !st.sentSummary {
			injectText = t.summary(st)
			st.sentSummary = true
		}
	case st.sentLen < len(st.out):
		injectText = string(st.out[st.sentLen:])
		st.sentLen = len(st.out)
	case final && len(st.out) == 0 && rawOutIsStr && rawOutStr != "":
		// 没有 terminal 累积时，rawOutput 是唯一的展示文本源。
		injectText = rawOutStr
	}
	if final && exitPtr != nil && !(*exitPtr == 0 && status == "completed") &&
		!strings.Contains(injectText, "Command exited with code") &&
		!strings.Contains(string(st.out), "Command exited with code") {
		if injectText == "" {
			if len(st.out) > 0 {
				injectText = fmt.Sprintf("\n\nCommand exited with code %d", *exitPtr)
			} else {
				injectText = fmt.Sprintf("Command exited with code %d", *exitPtr)
			}
		} else {
			injectText += fmt.Sprintf("\n\nCommand exited with code %d", *exitPtr)
		}
	}

	bounded, omitted := t.bound(injectText)
	if omitted > 0 {
		metrics.ToolResultOmitted(omitted)
	}
	if bounded != "" {
		h := hashText(bounded)
		if st.lastSentHash != "" && h == st.lastSentHash {
			if ref := repeatRef(bounded); len(ref) < len(bounded) {
				bounded = ref
				metrics.ToolResultDeduped()
			}
		} else {
			st.lastSentHash = h
		}
	}
	inject := !hasText && !suppressInject && bounded != ""

	// content 处理：先删 terminal 项；注入时替换为文本项
	// （其余非 terminal 条目保留，与 tool_call 的保留规则一致）。
	if hasItems || inject {
		kept := make([]json.RawMessage, 0, len(items))
		removedTerminal := false
		for _, it := range items {
			if contentItemType(it) == "terminal" {
				removedTerminal = true
				continue
			}
			kept = append(kept, it)
		}
		if inject {
			textItem, err := json.Marshal(map[string]any{
				"type": "content",
				"content": map[string]any{
					"type": "text",
					"text": bounded,
				},
			})
			if err == nil {
				newItems := append([]json.RawMessage{textItem}, kept...)
				if b, err := json.Marshal(newItems); err == nil {
					upd["content"] = b
					changed = true
				}
			}
		} else if removedTerminal {
			changed = true
			if len(kept) == 0 {
				delete(upd, "content")
			} else if b, err := json.Marshal(kept); err == nil {
				upd["content"] = b
			} else {
				changed = false
			}
		}
	}

	// 最终状态且 rawOutput 缺失：只在没有重复回传内容时补一个有界快照。
	// 内容面已经承载过的全文不再在 rawOutput 里重发（流量放大器）。
	if final && !rawOutPresent && !suppressInject && !inject {
		full := st.fullText(rawOutStrOrEmpty(rawOutIsStr, rawOutStr), exitPtr, status)
		if full != "" && (!hasText || len(st.out) > 0) {
			ro, omitted := t.bound(full)
			if omitted > 0 {
				metrics.ToolResultOmitted(omitted)
			}
			if b, err := json.Marshal(ro); err == nil {
				upd["rawOutput"] = b
				changed = true
			}
		}
	}

	// 最终状态后清理累积状态，保留已发标记防重复注入。
	if final && id != "" {
		delete(t.calls, id)
		t.finished[id] = true
	}
	return changed
}

func hashText(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func repeatRef(s string) string {
	return fmt.Sprintf("[bridge-repeat sha256=%s bytes=%d ref=content]", hashText(s), len(s))
}

// splitHeadTail 返回头/尾保留长度。只从已有界里切分，不发明新帽。
func (t *termDisplay) splitHeadTail() (int, int) {
	n := t.policy.MaxInjectBytes.Bytes
	if n <= 0 {
		n = t.policy.BreakerBytes.Bytes
	}
	if n <= 0 {
		return 0, 0
	}
	return int(n / 2), int(n / 4)
}

// bound 按 MaxInjectBytes 截断一次注入文本：头+尾+省略计数。
// 0=不限，原样返回。
func (t *termDisplay) bound(text string) (string, int64) {
	lim := t.policy.MaxInjectBytes.Bytes
	if lim <= 0 || int64(len(text)) <= lim {
		return text, 0
	}
	hn, tn := t.splitHeadTail()
	head, tail := runePrefix(text, hn), runeSuffix(text, tn)
	omitted := int64(len(text) - len(head) - len(tail))
	if omitted < 0 {
		omitted = 0
	}
	metrics.ToolResultTruncated()
	return fmt.Sprintf("%s\n[bridge-truncated sha256=%s bytes=%d omitted=%d]\n%s",
		head, hashText(text), len(text), omitted, tail), omitted
}

// summary 生成熔断后的有界摘要（只发一次）。
func (t *termDisplay) summary(st *termCallState) string {
	text := string(st.out)
	if text == "" {
		return ""
	}
	hn, tn := t.splitHeadTail()
	head, tail := runePrefix(text, hn), runeSuffix(text, tn)
	omitted := st.total - int64(len(head)) - int64(len(tail))
	if omitted < 0 {
		omitted = 0
	}
	return fmt.Sprintf("%s\n[bridge-breaker sha256=%s total=%d omitted=%d]\n%s",
		head, hashText(text), st.total, omitted, tail)
}

// runePrefix 返回开头至多 n 字节，终点对齐到 UTF-8 字符边界。
func runePrefix(s string, n int) string {
	if n <= 0 {
		return ""
	}
	if len(s) <= n {
		return s
	}
	i := n
	for i > 0 && (s[i]&0xC0) == 0x80 {
		i--
	}
	return s[:i]
}

// runeSuffix 返回末尾至多 n 字节，起点对齐到 UTF-8 字符边界。
func runeSuffix(s string, n int) string {
	if n <= 0 {
		return ""
	}
	if len(s) <= n {
		return s
	}
	i := len(s) - n
	for i < len(s) && (s[i]&0xC0) == 0x80 {
		i++
	}
	return s[i:]
}

func rawOutStrOrEmpty(isStr bool, s string) string {
	if !isStr {
		return ""
	}
	return s
}

// terminalOutputData 取 _meta.terminal_output.data（字符串）。
func terminalOutputData(upd map[string]json.RawMessage) (string, bool) {
	meta, ok := metaMap(upd)
	if !ok {
		return "", false
	}
	raw, ok := meta["terminal_output"]
	if !ok {
		return "", false
	}
	var v struct {
		Data *string `json:"data"`
	}
	if json.Unmarshal(raw, &v) != nil || v.Data == nil {
		return "", false
	}
	return *v.Data, true
}

// terminalExitCode 取 _meta.terminal_exit.exit_code。
func terminalExitCode(upd map[string]json.RawMessage) (int, bool) {
	meta, ok := metaMap(upd)
	if !ok {
		return 0, false
	}
	raw, ok := meta["terminal_exit"]
	if !ok {
		return 0, false
	}
	var v struct {
		ExitCode *float64 `json:"exit_code"`
	}
	if json.Unmarshal(raw, &v) != nil || v.ExitCode == nil {
		return 0, false
	}
	return int(*v.ExitCode), true
}

func metaMap(upd map[string]json.RawMessage) (map[string]json.RawMessage, bool) {
	raw, ok := upd["_meta"]
	if !ok {
		return nil, false
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil {
		return nil, false
	}
	return m, true
}
