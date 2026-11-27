// Turn 级重试：网关 504/502/503/429 打死 turn 的 durable fix（2026-11-25）。
//
// 背景：Claude 收到网关 504 后把 "API Error: 504..." 当普通文本发出来，
// 立即以 stopReason "rejected" 结束 turn，不重试；acp-remote 之前根本不
// 解析 turn 结束原因（stopReason 引用数为 0），一个 rejected 的 turn 在它
// 看来就是一次正常完成的交互。
//
// 做法：在 ACP 字节流里识别 turn 边界与失败原因，可重试时扣住这次
// session/prompt 的响应（不转发给 codeg），按 full-jitter 指数退避等一
// 会儿，再向**同一 agent**重发一个“继续”prompt（不是原样重放原 prompt，
// 避免重复副作用）；重试 turn 成功后把它的响应改回原请求 id 再转发，
// codeg 看到的就是一个变长了的正常 turn。
//
// 关键不变量：
// - 只重试 stopReason 为 "rejected"/"error" 且错误文本含 504/502/503/
// 429/overloaded 的 turn；400/401/403 一律不重试。
// - 例外：stopReason 为 "end_turn" 时，只有 agent 文本含明确的 504 错误
// 信号（"API Error: 504" / origin_gateway_timeout / 504 紧邻 gateway
// time-out）才重试——agent 把 504 当文本输出、turn 却正常结束的形态
// （2026-11-27）。裸 "504"、"1,504"、"overloaded" 一词都不算；
// 响应自带的 error.message 也不算：qoder 响应常带几百字符的 routine
// error.message（内容不可考），turn 成功做完工作时它也可能在场，
// 按它重试会重复副作用（见 isEndTurn504Text）。
// - 绝不走 handleSessionResult 的换后端/本地回落逻辑：504 时 agent 往往
// 已写文件，换后端重跑会重复副作用；只在同一 agent 上继续。
// - 退避复用 internal/session.Backoff（full-jitter，factor 2），但用
// turn 级自己的参数（默认 base 120s / cap 480s / 3 次，总等待至多
// 840s），不用传输层的 500ms/30s 参数。
// - codeg 在 turn 结束前不会发下一个 prompt，所以扣住响应期间不会有
// 新 prompt 抢跑；session/cancel 到达时放弃重试、原样放行扣住的响应。
package sessionclient

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/stickland1101/bridge/internal/session"
)

// TurnRetryConfig 是 turn 级重试的预算。Attempts<=0 表示关闭。
type TurnRetryConfig struct {
	Attempts  int
	BaseDelay time.Duration
	MaxDelay  time.Duration
}

// DefaultTurnRetryConfig 是默认预算：初始 120s（对齐 504 响应体的
// retry_after=120），倍数 2，上限 480s，最多 3 次，总等待至多 840s。
// codeg 的 idle timeout 已调到 1800s，3 次退避能完整跑完。
func DefaultTurnRetryConfig() TurnRetryConfig {
	return TurnRetryConfig{Attempts: 3, BaseDelay: 120 * time.Second, MaxDelay: 480 * time.Second}
}

// TurnRetryConfigFromEnv 从 BRIDGE_TURN_RETRY_* 读预算（沿用 BRIDGE_* 风格）。
// BRIDGE_TURN_RETRY_ATTEMPTS：最大重试次数，默认 3，0 关闭，上限 10。
// BRIDGE_TURN_RETRY_BASE_DELAY：初始退避，默认 120s（"120s"/"2m" 或纯秒数）。
// BRIDGE_TURN_RETRY_MAX_DELAY：单次退避上限，默认 480s（格式同上）。
// 非法值退回默认值，不致命。
func TurnRetryConfigFromEnv(getenv func(string) (string, bool)) TurnRetryConfig {
	cfg := DefaultTurnRetryConfig()
	if getenv == nil {
		return cfg
	}
	if v, ok := getenv("BRIDGE_TURN_RETRY_ATTEMPTS"); ok {
		if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil {
			cfg.Attempts = n
		}
	}
	if v, ok := getenv("BRIDGE_TURN_RETRY_BASE_DELAY"); ok {
		if d, ok := parseRetryDelay(v); ok {
			cfg.BaseDelay = d
		}
	}
	if v, ok := getenv("BRIDGE_TURN_RETRY_MAX_DELAY"); ok {
		if d, ok := parseRetryDelay(v); ok {
			cfg.MaxDelay = d
		}
	}
	if cfg.Attempts < 0 {
		cfg.Attempts = 0
	}
	if cfg.Attempts > 10 {
		cfg.Attempts = 10
	}
	if cfg.BaseDelay <= 0 {
		cfg.BaseDelay = DefaultTurnRetryConfig().BaseDelay
	}
	if cfg.MaxDelay < cfg.BaseDelay {
		cfg.MaxDelay = cfg.BaseDelay
	}
	return cfg
}

// parseRetryDelay 解析 "120s"/"2m" 或纯秒数 "120"。
func parseRetryDelay(s string) (time.Duration, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	if d, err := time.ParseDuration(s); err == nil && d > 0 {
		return d, true
	}
	if n, err := strconv.Atoi(s); err == nil && n > 0 {
		return time.Duration(n) * time.Second, true
	}
	return 0, false
}

var (
	// retryableCodeRe：明确的瞬时/过载状态码。529（Claude overloaded）
	// 不在这里，由下面的 overloaded 关键词覆盖。
	// 状态码前一位不能是字母/数字/下划线/逗号/点："1,504"/"1504"/
	// "2.504" 里的 504 是千分位/版本号，不是 HTTP 状态码（2026-11-27
	// ce3fce98 的 "1,504 instruments" 曾被误认成 HTTP 504）。
	// RE2 没有 lookbehind，用 (?:^|[^\w,.]) 前缀 + 子组取码。
	retryableCodeRe = regexp.MustCompile(`(?:^|[^\w,.])(429|502|503|504)\b`)
	// nonRetryableCodeRe：客户端确定性错误。出现时只要没有可重试码就不重试。
	nonRetryableCodeRe = regexp.MustCompile(`(?:^|[^\w,.])(400|401|403|404|422)\b`)
	// retryableKeywordRe：状态码之外的过载/网关超时表述。
	// overloaded 要整词：CLAUDE_CODE_OVERLOADED_RETRY 这样的变量名里
	// 也含 OVERLOADED（2026-11-27 cb851f84 的正常 turn 曾被误认）。
	retryableKeywordRe = regexp.MustCompile(`(?i)\boverloaded\b|gateway\s*time-?out|service unavailable|too many requests|rate[ _-]?limit`)
)

// end_turn 文本里才认的明确 504 信号（严格版，见 isEndTurn504Text）：
//   - "API Error: 504"（Claude 式错误前缀）；
//   - origin_gateway_timeout（Cloudflare error_name）；
//   - 504 与 gateway time-out 在 120 字符内相邻（Cloudflare 标题
//     "Error 504: Gateway time-out" / "504 Gateway Time-out"）。
//
// 裸 "504"、"1,504"、"overloaded"、单独的 "gateway time-out"
// 都不算——正常 turn 的文本里常出现这些（2026-11-27 ce3fce98 的
// "1,504 instruments"、cb851f84 的 CLAUDE_CODE_OVERLOADED_RETRY）。
var (
	endTurnAPIError504Re = regexp.MustCompile(`(?i)api\s+error:\s*504\b`)
	endTurnOriginGwRe    = regexp.MustCompile(`(?i)origin_gateway_timeout`)
	endTurn504NearGwRe   = regexp.MustCompile(`(?i)504[\s\S]{0,120}?gateway\s*time-?out|gateway\s*time-?out[\s\S]{0,120}?504`)
)

// isEndTurn504Text 判断 end_turn 的 agent 文本是否含明确的 504 错误信号。
// 只看 agent 文本（调用方须传 agent 文本，不要传 combined）：响应自带
// 的 error.message 不算，见文件头注释。
func isEndTurn504Text(errText string) bool {
	return endTurnAPIError504Re.MatchString(errText) ||
		endTurnOriginGwRe.MatchString(errText) ||
		endTurn504NearGwRe.MatchString(errText)
}

// IsRetryableTurnFailure 判断一个已结束的 turn 是否值得重试。
//
// stopReason 为 "rejected"/"error"（turn 失败）且错误文本里含可重试
// 信号时重试；"cancelled" 等一律不重试；400/401/403/404/422 这类客户端
// 错误一律不重试。errText 是本 turn 内 agent 发出的 agent_message_chunk
// 文本 + 响应自带的错误消息。
// 例外：stopReason 为 "end_turn" 时，只有 agent 文本含明确的 504 错误
// 信号才重试（isEndTurn504Text）；此时调用方应保证 errText 就是 agent
// 文本（ObserveServerLine 对 end_turn 传 agent 文本，不传 combined）。
func IsRetryableTurnFailure(stopReason, errText string) bool {
	switch stopReason {
	case "rejected", "error":
		if retryableCodeRe.MatchString(errText) {
			return true
		}
		if nonRetryableCodeRe.MatchString(errText) {
			return false
		}
		return retryableKeywordRe.MatchString(errText)
	case "end_turn":
		return isEndTurn504Text(errText)
	default:
		return false
	}
}

// RetryableCause 返回 errText 里命中的可重试原因（"HTTP 504" 或关键词），
// 用于日志与"继续"prompt；空表示不可重试。
//
// stopReason 决定用哪套信号，必须与 IsRetryableTurnFailure 的判定一致
// （调用方须传判定用的同一份文本：end_turn 传 agent 文本，其余传
// combined）：
//   - end_turn：只有 isEndTurn504Text 的明确 504 信号才有 cause；
//   - rejected/error：状态码 > 非重试码（403 等优先于关键词）> 关键词；
//   - 其余 stopReason 一律无 cause。
//
// isEndTurn504Text 的兜底（裸 origin_gateway_timeout）只在 end_turn 分支
// 有效；以前不分 stopReason 地调用，会在 error turn 上写出
// "cause=HTTP 504 + retryable=false" 的自相矛盾日志（2026-11-27 探针 5）。
func RetryableCause(stopReason, errText string) string {
	switch stopReason {
	case "end_turn":
		if isEndTurn504Text(errText) {
			return "HTTP 504"
		}
		return ""
	case "rejected", "error":
		if m := retryableCodeRe.FindStringSubmatch(errText); m != nil {
			return "HTTP " + m[1]
		}
		if nonRetryableCodeRe.MatchString(errText) {
			return ""
		}
		if m := retryableKeywordRe.FindString(errText); m != "" {
			return m
		}
		return ""
	default:
		return ""
	}
}

// errTextCap 是每 turn 累积的 agent 文本上限：只用来找错误信号，不必全留。
const errTextCap = 16 << 10

// turnRetryIDPrefix 是注入的“继续”prompt 的请求 id 前缀：
// 响应 id 带此前缀的就是重试 turn 的响应，转发给 codeg 时要改回原 prompt id。
const turnRetryIDPrefix = "bridge-turn-retry-"

// continuePromptText 是“继续”prompt 的正文：语义是“从停下的地方继续”，
// 不是原样重放原 prompt，避免重复副作用；agent 上下文里已有失败记录，
// 它自己知道做到哪了。
func continuePromptText(cause string) string {
	if cause == "" {
		cause = "网关错误"
	}
	return fmt.Sprintf("上一个 turn 因网关错误（%s）未能完成。请从停下的地方继续完成任务，不要从头重做已完成的工作；已写入磁盘的内容以磁盘现状为准。", cause)
}

// buildContinuePrompt 拼一个 session/prompt 请求行（带换行）。
func buildContinuePrompt(id, sessionID, text string) []byte {
	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  "session/prompt",
		"params": map[string]any{
			"sessionId": sessionID,
			"prompt":    []any{map[string]any{"type": "text", "text": text}},
		},
	}
	b, _ := json.Marshal(req)
	return append(b, '\n')
}

// clientRequest 是客户端（codeg）发来的 JSON-RPC 请求。
type clientRequest struct {
	id        string // id 的原始 JSON（如 5 或 "abc"）
	method    string
	sessionID string
}

// parseClientRequest 解析一行客户端 JSON-RPC 请求；通知（无 id）与非 JSON 行返回 false。
func parseClientRequest(line []byte) (clientRequest, bool) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' || !bytes.Contains(trimmed, []byte(`"method"`)) {
		return clientRequest{}, false
	}
	var msg struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params *struct {
			SessionID string `json:"sessionId"`
		} `json:"params"`
	}
	if json.Unmarshal(trimmed, &msg) != nil || msg.Method == "" || len(msg.ID) == 0 {
		return clientRequest{}, false
	}
	out := clientRequest{id: string(msg.ID), method: msg.Method}
	if msg.Params != nil {
		out.sessionID = msg.Params.SessionID
	}
	return out, true
}

// isClientCancel 判断一行是不是 session/cancel 通知。
func isClientCancel(line []byte) bool {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' || !bytes.Contains(trimmed, []byte("session/cancel")) {
		return false
	}
	var msg struct {
		Method string `json:"method"`
	}
	if json.Unmarshal(trimmed, &msg) != nil {
		return false
	}
	return msg.Method == "session/cancel"
}

// serverResponse 是服务端（agent）回来的 JSON-RPC 响应。
type serverResponse struct {
	id         string // id 的原始 JSON
	stopReason string // session/prompt result.stopReason
	errMsg     string // JSON-RPC error.message
	sessionID  string // session/new result.sessionId
	hasError   bool
}

// parseServerResponse 解析一行服务端 JSON-RPC 响应；请求/通知/非 JSON 行返回 false。
func parseServerResponse(line []byte) (serverResponse, bool) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' || bytes.Contains(trimmed, []byte(`"method"`)) {
		return serverResponse{}, false
	}
	var msg struct {
		ID     json.RawMessage `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(trimmed, &msg) != nil || len(msg.ID) == 0 {
		return serverResponse{}, false
	}
	if len(msg.Result) == 0 && msg.Error == nil {
		return serverResponse{}, false
	}
	out := serverResponse{id: string(msg.ID)}
	if msg.Error != nil {
		out.hasError = true
		out.errMsg = msg.Error.Message
	}
	if len(msg.Result) > 0 {
		var res struct {
			StopReason string `json:"stopReason"`
			SessionID  string `json:"sessionId"`
		}
		if json.Unmarshal(msg.Result, &res) == nil {
			out.stopReason = res.StopReason
			out.sessionID = res.SessionID
		}
	}
	return out, true
}

// parseAgentMessageChunk 从 session/update 通知里取 agent_message_chunk 的文本。
// 只有 agent 自己发出的消息文本参与可重试判定：工具输出（tool_call_update
// 里也可能含 "504" 字样）不算，避免假阳性。
func parseAgentMessageChunk(line []byte) (string, bool) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' || !bytes.Contains(trimmed, []byte("agent_message_chunk")) {
		return "", false
	}
	var msg struct {
		Method string `json:"method"`
		Params *struct {
			Update *struct {
				SessionUpdate string `json:"sessionUpdate"`
				Content       *struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			} `json:"update"`
		} `json:"params"`
	}
	if json.Unmarshal(trimmed, &msg) != nil || msg.Method != "session/update" ||
		msg.Params == nil || msg.Params.Update == nil {
		return "", false
	}
	if msg.Params.Update.SessionUpdate != "agent_message_chunk" {
		return "", false
	}
	c := msg.Params.Update.Content
	if c == nil || c.Type != "text" {
		return "", false
	}
	return c.Text, true
}

// TurnRetrier 是 turn 级重试的状态机：
// - ObserveClientLine 看 codeg 发来的行：记 prompt 请求 id/sessionId，
// cancel 或新 prompt 到达时放弃待重试并放行扣住的响应。
// - ObserveServerLine 看 agent 回来的行：累积 agent 文本；prompt 响应
// 可重试时扣住它并按退避排期注入“继续”prompt，否则原样放行；
// 重试 turn 的响应成功/不可重试时改回原 id 再放行。
//
// 注入靠 inject 回调把请求行追加到 stdin 日志（Input.Append）：stdin
// 发送协程会把它发给远端；断线重连时按已确认偏移续发，不会重复提交。
// 所有方法对 nil 接收者安全（未启用时直接放行）。
type TurnRetrier struct {
	cfg    TurnRetryConfig
	logf   func(string, ...any)
	inject func([]byte)

	mu            sync.Mutex
	backoff       *session.Backoff
	promptID      string            // 原 prompt 请求 id（原始 JSON）
	sessionID     string            // 当前会话 id
	pendingMethod map[string]string // 请求 id 原始 JSON -> method（只记 session/prompt 与 session/new）
	errText       strings.Builder   // 本 turn 累积的 agent 文本
	attempts      int               // 当前 prompt 已注入的重试次数
	held          []byte            // 扣住的 rejected 响应（重试排期中）
	heldID        string            // 扣住的响应的 id（原始 JSON）：注入 id 时放行要改回原 prompt id
	retryCause    string            // 本次重试的原因
	timer         *time.Timer
	gen           int // 代际：每次放弃/新 prompt +1，过期定时器靠它认出自己已失效
}

// NewTurnRetrier 构造重试器。logf 为 nil 时不打日志；inject 为 nil 时不注入
// （只做判定，测试用）。
func NewTurnRetrier(cfg TurnRetryConfig, logf func(string, ...any), inject func([]byte)) *TurnRetrier {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	if cfg.Attempts <= 0 {
		// 关闭状态也要留一行：否则“一次都没触发”与“根本没开启”无法区分。
		logf("TURN-RETRY-DISABLED attempts=%d", cfg.Attempts)
	} else {
		logf("TURN-RETRY-CONFIG attempts=%d base=%s max=%s", cfg.Attempts, cfg.BaseDelay, cfg.MaxDelay)
	}
	return &TurnRetrier{
		cfg:           cfg,
		logf:          logf,
		inject:        inject,
		pendingMethod: map[string]string{},
	}
}

func (t *TurnRetrier) disabled() bool { return t == nil || t.cfg.Attempts <= 0 }

// ObserveClientLine 处理一行客户端发来的原始行。返回需要立即转发给 codeg
// 的行（仅在放弃待重试时为扣住的响应），其余返回 nil。
// 调用方须把返回的行绕开 turnRetryWriter 直接写给下游，否则它会被再次扣住。
func (t *TurnRetrier) ObserveClientLine(line []byte) []byte {
	if t.disabled() {
		return nil
	}
	if isClientCancel(line) {
		return t.abort("client cancel")
	}
	req, ok := parseClientRequest(line)
	if !ok {
		return nil
	}
	switch req.method {
	case "session/prompt":
		t.mu.Lock()
		var fwd []byte
		if t.held != nil {
			// 协议上 codeg 不会没等到响应就发新 prompt；万一来了，先放行
			// 旧响应（旧 turn 已有结论），再跟踪新 prompt。
			fwd = t.takeHeldLocked()
			t.stopTimerLocked()
		}
		t.gen++
		t.promptID = req.id
		if req.sessionID != "" {
			t.sessionID = req.sessionID
		}
		t.errText.Reset()
		t.attempts = 0
		t.retryCause = ""
		t.backoff = session.NewBackoff(t.cfg.BaseDelay, t.cfg.MaxDelay, 2, time.Now().UnixNano())
		t.pendingMethod[req.id] = "session/prompt"
		sid := t.sessionID
		t.mu.Unlock()
		t.logf("TURN-RETRY-TRACK method=session/prompt id=%s session=%s held=%v", req.id, sid, fwd != nil)
		return fwd
	case "session/new":
		t.mu.Lock()
		if req.sessionID != "" {
			t.sessionID = req.sessionID
		}
		t.pendingMethod[req.id] = "session/new"
		sid := t.sessionID
		t.mu.Unlock()
		t.logf("TURN-RETRY-TRACK method=session/new id=%s session=%s", req.id, sid)
	}
	return nil
}

// ObserveServerLine 处理一行服务端回来的原始行。返回要写给 codeg 的字节：
// nil 表示扣住（进入重试排期），其余原样或改 id 后放行。
func (t *TurnRetrier) ObserveServerLine(line []byte) []byte {
	if t.disabled() {
		return line
	}
	if text, ok := parseAgentMessageChunk(line); ok {
		t.mu.Lock()
		if t.errText.Len() < errTextCap {
			if rem := errTextCap - t.errText.Len(); len(text) > rem {
				text = text[:rem]
			}
			t.errText.WriteString(text)
			t.errText.WriteByte('\n')
		}
		t.mu.Unlock()
		return line
	}
	resp, ok := parseServerResponse(line)
	if !ok {
		return line
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	method := t.pendingMethod[resp.id]
	delete(t.pendingMethod, resp.id)
	if method == "" {
		// 不是跟踪中的请求（例如 agent 主动发的请求响应、或注入 id 没对上）：
		// 不碰，直接放行。留行：否则“响应没被跟踪”在生产上完全不可见。
		t.logf("TURN-RETRY-UNTRACKED id=%s stopReason=%s hasError=%v", resp.id, resp.stopReason, resp.hasError)
		return line
	}
	if method == "session/new" {
		if resp.sessionID != "" {
			t.sessionID = resp.sessionID
		}
		t.logf("TURN-RETRY-SESSION id=%s session=%s", resp.id, t.sessionID)
		return line
	}
	// method == "session/prompt"：turn 边界。
	injected := isRetryID(resp.id)
	stopReason := resp.stopReason
	if stopReason == "" && resp.hasError {
		// JSON-RPC error 响应没有 stopReason，按失败 turn 处理。
		stopReason = "error"
	}
	combined := t.errText.String()
	if resp.errMsg != "" {
		combined += "\n" + resp.errMsg
	}
	// end_turn 只按 agent 文本判定（不含 errMsg）：响应 error.message
	// 里可能带陈旧的 turn 中错误，而 turn 本身已成功（见文件头注释）。
	// 其余 stopReason 沿用 combined（含 errMsg）。
	retryable := false
	if stopReason == "end_turn" {
		retryable = isEndTurn504Text(t.errText.String())
	} else {
		retryable = IsRetryableTurnFailure(stopReason, combined)
	}
	// cause 与判定用同一份文本、同一套信号（见 RetryableCause）：
	// end_turn 只看 agent 文本，其余看 combined。
	causeText := combined
	if stopReason == "end_turn" {
		causeText = t.errText.String()
	}
	if retryable && t.attempts < t.cfg.Attempts {
		if t.sessionID == "" {
			// 没有 sessionId 拼不出“继续”prompt：不扣，直接放行。
			t.logf("TURN-RETRY-SKIP stopReason=%s cause=%s（无 sessionId）", stopReason, RetryableCause(stopReason, causeText))
			return line
		}
		cause := RetryableCause(stopReason, causeText)
		// form 区分触发形态：被拒收的 turn 与带着 504 文本正常
		// 结束的 turn（2026-11-27 缺口），便于日志里区分。
		form := "rejected"
		if stopReason == "end_turn" {
			form = "end_turn_text_504"
		}
		t.attempts++
		t.retryCause = cause
		t.held = append([]byte(nil), line...)
		t.heldID = resp.id
		delay := t.backoff.Next()
		gen := t.gen
		t.timer = time.AfterFunc(delay, func() { t.fireRetry(gen) })
		t.logf("TURN-RETRY-SCHEDULED attempt=%d/%d delay=%s stopReason=%s cause=%s form=%s session=%s",
			t.attempts, t.cfg.Attempts, delay, stopReason, cause, form, t.sessionID)
		return nil
	}
	if injected {
		// 重试 turn 的响应：成功或不可重试时，改回原 prompt id 再放行，
		// codeg 看到的就是原 turn 的一次正常结束。
		if t.promptID == "" {
			return line
		}
		rewritten := rewriteResponseID(line, resp.id, t.promptID)
		if rewritten == nil {
			t.logf("TURN-RETRY-ID-REWRITE-MISS id=%s（原样放行）", resp.id)
			return line
		}
		return rewritten
	}
	// 原 prompt 的响应：成功或不可重试/预算用尽，原样放行。
	// 留一行判定日志：否则“不可重试”与“根本没走到判定”无法区分。
	t.logf("TURN-RETRY-NO-RETRY stopReason=%s cause=%s retryable=%v attempts=%d/%d session=%v errTextLen=%d injected=%v",
		stopReason, RetryableCause(stopReason, causeText), retryable, t.attempts, t.cfg.Attempts, t.sessionID != "", len(combined), injected)
	return line
}

// abort 放弃待重试：停掉定时器、放行扣住的响应。无待重试时返回 nil。
func (t *TurnRetrier) abort(reason string) []byte {
	if t.disabled() {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.held == nil {
		return nil
	}
	t.gen++
	t.stopTimerLocked()
	held := t.takeHeldLocked()
	t.logf("TURN-RETRY-ABORT reason=%s（放行扣住的响应）", reason)
	return held
}

// Flush 在会话结束时调用：放弃待重试并返回扣住的响应（调用方负责写出）。
// 之后状态机仍可用于下一次会话（新 prompt 会重置每 turn 状态）。
func (t *TurnRetrier) Flush() []byte {
	return t.abort("session end")
}

func (t *TurnRetrier) stopTimerLocked() {
	if t.timer != nil {
		t.timer.Stop()
		t.timer = nil
	}
}

// takeHeldLocked 取出扣住的响应并清空。扣住的是重试 turn 的响应时，
// id 要改回原 prompt id 再放行，否则 codeg 等不到它那次 prompt 的响应。
func (t *TurnRetrier) takeHeldLocked() []byte {
	held := t.held
	t.held = nil
	if held == nil {
		return nil
	}
	heldID := t.heldID
	t.heldID = ""
	if isRetryID(heldID) && t.promptID != "" {
		if rewritten := rewriteResponseID(held, heldID, t.promptID); rewritten != nil {
			return rewritten
		}
		t.logf("TURN-RETRY-ID-REWRITE-MISS id=%s（原样放行）", heldID)
	}
	return held
}

// fireRetry 是退避到期后的注入动作（定时器回调）。代际不符说明期间已有
// 新 prompt/放弃动作，本次注入已失效，直接丢弃。
func (t *TurnRetrier) fireRetry(gen int) {
	t.mu.Lock()
	if gen != t.gen || t.held == nil || t.sessionID == "" {
		t.mu.Unlock()
		return
	}
	cause := t.retryCause
	attempt := t.attempts
	sid := t.sessionID
	t.errText.Reset()
	// 注入即接管：扣住的原响应已被重试 turn 取代，之后不再放行它
	// （重试 turn 的响应才是 codeg 要等的答案）；同时把注入请求的 id
	// 登记到 pendingMethod，否则重试响应会对不上号而被原样放行。
	// held 在同一把锁内清掉，所以 abort/Flush 不可能插在“检查通过”与
	// “注入”之间造成重复动作。
	t.held = nil
	t.heldID = ""
	id := turnRetryIDPrefix + strconv.Itoa(attempt)
	t.pendingMethod[strconv.Quote(id)] = "session/prompt"
	t.mu.Unlock()
	line := buildContinuePrompt(id, sid, continuePromptText(cause))
	t.logf("TURN-RETRY-INJECT attempt=%d session=%s cause=%s", attempt, sid, cause)
	if t.inject != nil {
		t.inject(line)
	}
}

// isRetryID 判断响应 id 是不是注入的重试 prompt 的 id。
func isRetryID(rawID string) bool {
	var s string
	if err := json.Unmarshal([]byte(rawID), &s); err != nil {
		return false
	}
	return strings.HasPrefix(s, turnRetryIDPrefix)
}

// rewriteResponseID 把响应行里的 "id":<oldRaw> 换成 "id":<newRaw>，其余字节不动。
// 找不到原样 id 时返回 nil。
func rewriteResponseID(line []byte, oldRaw, newRaw string) []byte {
	needle := []byte(`"id":` + oldRaw)
	if i := bytes.Index(line, needle); i >= 0 {
		out := append([]byte(nil), line[:i]...)
		out = append(out, []byte(`"id":`+newRaw)...)
		out = append(out, line[i+len(needle):]...)
		return out
	}
	return nil
}

// turnRetryWriter 是包在 stdout 外层的按行 writer：把服务端回来的每行先过
// TurnRetrier（扣住/改写 prompt 响应），其余原样写给下游。
// 部分行（无换行）缓存在内，Flush 时原样放行。
type TurnRetryWriter struct {
	mu   sync.Mutex
	out  io.Writer
	tr   *TurnRetrier
	part []byte
}

// NewTurnRetryWriter 构造 writer；tr 为 nil 时就是透传。
func NewTurnRetryWriter(out io.Writer, tr *TurnRetrier) *TurnRetryWriter {
	return &TurnRetryWriter{out: out, tr: tr}
}

func (w *TurnRetryWriter) Write(p []byte) (int, error) {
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
		var out []byte
		if w.tr != nil {
			out = w.tr.ObserveServerLine(line)
		} else {
			out = line
		}
		if out == nil {
			continue
		}
		if _, err := w.out.Write(out); err != nil {
			return len(p), err
		}
	}
	return len(p), nil
}

// Flush 写出残行与会话结束时扣住的响应（若有）。残行是不完整 JSON，直接放行。
func (w *TurnRetryWriter) Flush() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if len(w.part) > 0 {
		line := w.part
		w.part = nil
		if _, err := w.out.Write(line); err != nil {
			return err
		}
	}
	if w.tr != nil {
		if held := w.tr.Flush(); held != nil {
			_, err := w.out.Write(held)
			return err
		}
	}
	return nil
}
