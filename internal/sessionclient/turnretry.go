// Turn 级重试：网关 504/502/503/429 打死 turn 的 durable fix（2026-11-25；
// 2026-11-27 按 D 报告收敛：分类表扩到 500/408/402 + 上下文耗尽/413/
// 预算耗尽否决，full-jitter 换确定性抖动 80–120%，Retry-After 机会性解析）。
//
// 背景：Claude 收到网关 504 后把 "API Error: 504..." 当普通文本发出来，
// 立即以 stopReason "rejected" 结束 turn，不重试；acp-remote 之前根本不
// 解析 turn 结束原因（stopReason 引用数为 0），一个 rejected 的 turn 在它
// 看来就是一次正常完成的交互。
//
// 做法：在 ACP 字节流里识别 turn 边界与失败原因，可重试时扣住这次
// session/prompt 的响应（不转发给 codeg），按确定性抖动指数退避等一
// 会儿，再向**同一 agent**重发一个“继续”prompt（不是原样重放原 prompt，
// 避免重复副作用）；重试 turn 成功后把它的响应改回原请求 id 再转发，
// codeg 看到的就是一个变长了的正常 turn。
//
// 关键不变量：
// - 只重试 stopReason 为 "rejected"/"error" 且错误文本含可重试信号的
// turn；400/401/402/403/404/422、上下文耗尽、413、预算/配额耗尽一律
// 不重试（否决优先于可重试码）；unknown（无信号）默认不重试。
// - 例外：stopReason 为 "end_turn" 时，只有 agent 文本含明确的 504 错误
// 信号（"API Error: 504" / origin_gateway_timeout / 504 紧邻 gateway
// time-out）才重试——agent 把 504 当文本输出、turn 却正常结束的形态
// （2026-11-27）。裸 "504"、"1,504"、"overloaded" 一词都不算；
// 响应自带的 error.message 也不算：qoder 响应常带几百字符的 routine
// error.message（内容不可考），turn 成功做完工作时它也可能在场，
// 按它重试会重复副作用（见 isEndTurn504Text）。
// - 绝不走 handleSessionResult 的换后端/本地回落逻辑：504 时 agent 往往
// 已写文件，换后端重跑会重复副作用；只在同一 agent 上继续。
// - 退避是独立的确定性抖动函数 deterministicTurnBackoff（80–120%，
// FNV 种子 sessionID:attempt），不用 internal/session.Backoff（传输层
// WS 重连的 full-jitter 不动）；默认 base 120s / cap 480s / 3 次，
// 等待区间 96–144 / 192–288 / 384–576 秒，总计 672–1008 秒。
// - codeg 在 turn 结束前不会发下一个 prompt，所以扣住响应期间不会有
// 新 prompt 抢跑；session/cancel 到达时放弃重试、原样放行扣住的响应。
//
// L4（2026-12-02）：补齐「网关瞬断 → pi 重试耗尽 → turn 以 end_turn 零产出
// 结束」这条漏网路径。2026-12-01 的 13:40/14:03/16:00 三次事故里，网关
// 429/502/503 瞬断 1–3 分钟，pi 内置重试（默认 3 次、2s 基数）耗尽后把 run
// 收尾成 end_turn；ACP 侧看到的就是一个「正常结束、零产出」的 turn，
// rejected/error 判定完全触发不到，会话直接死亡（16:00 一次杀 5 路）。
// 因此 end_turn 判定再多一条：本 turn 无实质产出（无 tool_call，且除
// 适配器的重试/错误提示外没有 agent 文本）+ 本 turn 出现供应商瞬断证据
// （429/502/503/504 文本、overloaded、或 pi-acp 适配器的
// "Retrying (attempt N/M, waiting Ns)..." / "Retry finished, resuming."
// 标记）→ 与 rejected/error 走同一条重发 continue 的路径、同一预算。
// 400/401/402/403/404/422、上下文耗尽/413/预算耗尽一律不重试；只要本 turn
// 有实质产出（tool_call 或非提示文本）就不重试——正常空 turn（agent 只回
// 一句短文）不会被打扰。
package sessionclient

import (
	"bytes"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// TurnRetryConfig 是 turn 级重试的预算。Attempts<=0 表示关闭。
type TurnRetryConfig struct {
	Attempts  int
	BaseDelay time.Duration
	MaxDelay  time.Duration
	// EmptyBackoffFloor 是 empty 回合落在「Pi 自动重试退避窗口内」时的
	// 最小等待（扩容 A，12-04/12-05 证据）：Pi 自己还在退避里重试同一个
	// 上游请求时注入 continue，只会再撞一次同样的 empty。0 表示用
	// DefaultEmptyBackoffFloor（35s，覆盖 Pi 的 30s 退避档）。
	EmptyBackoffFloor time.Duration
}

// DefaultEmptyBackoffFloor 是 empty 回合在 Pi 退避窗口内的默认最小等待：
// Pi 的内置 auto_retry 退避档位最高 30s，加 5s 余量确保「等过 Pi 这一档」。
const DefaultEmptyBackoffFloor = 35 * time.Second

// EmptyRetryLimit 是 empty 回合的重试上限（扩容 A：有界 ≤3 次）。
// 与 cfg.Attempts 取小：显式配更小的预算时以配置为准。
const EmptyRetryLimit = 3

// migrateContinueBackoffWindow 是「刚发生迁移 continue 注入」的有效窗口：
// 迁移接管后的头一个 empty 回合，Pi 往往还在原退避里，按退避期处理。
const migrateContinueBackoffWindow = 5 * time.Minute

// DefaultTurnRetryConfig 是默认预算：初始 120s（对齐 504 响应体的
// retry_after=120），倍数 2，上限 480s，最多 3 次；确定性抖动下总等待
// 672–1008 秒（期望 840 秒）。codeg 的 idle timeout 已调到 1800s，
// 3 次退避 + 4 个 turn 各自的运行时间仍在窗内。
func DefaultTurnRetryConfig() TurnRetryConfig {
	return TurnRetryConfig{
		Attempts:          3,
		BaseDelay:         120 * time.Second,
		MaxDelay:          480 * time.Second,
		EmptyBackoffFloor: DefaultEmptyBackoffFloor,
	}
}

// emptyBackoffFloor 返回生效的 empty 退避下限。
func (c TurnRetryConfig) emptyBackoffFloor() time.Duration {
	if c.EmptyBackoffFloor > 0 {
		return c.EmptyBackoffFloor
	}
	return DefaultEmptyBackoffFloor
}

// TurnRetryConfigFromEnv 从 BRIDGE_TURN_RETRY_* 读预算（沿用 BRIDGE_* 风格）。
// BRIDGE_TURN_RETRY_ATTEMPTS：最大重试次数，默认 3，0 关闭，上限 10。
// BRIDGE_TURN_RETRY_BASE_DELAY：初始退避，默认 120s（"120s"/"2m" 或纯秒数）。
// BRIDGE_TURN_RETRY_MAX_DELAY：单次退避上限，默认 480s（格式同上）。
// BRIDGE_TURN_RETRY_EMPTY_FLOOR：empty 回合在 Pi 退避窗口内的最小等待，
// 默认 35s（扩容 A）。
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
	if v, ok := getenv("BRIDGE_TURN_RETRY_EMPTY_FLOOR"); ok {
		if d, ok := parseRetryDelay(v); ok {
			cfg.EmptyBackoffFloor = d
		}
	}
	if cfg.EmptyBackoffFloor <= 0 {
		cfg.EmptyBackoffFloor = DefaultEmptyBackoffFloor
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
	// 不在这里，由下面的 overloaded 关键词覆盖；500/408 是 D 收敛新增
	// （Omnara 把全部 ≥500 归为供应商不可用；408 与 504 同族），409 不加
	// （agent/codeg 语境里常是会话绑定冲突等状态冲突）。
	// 状态码前一位不能是字母/数字/下划线/逗号/点："1,504"/"1504"/
	// "2.504" 里的 504 是千分位/版本号，不是 HTTP 状态码（2026-11-27
	// ce3fce98 的 "1,504 instruments" 曾被误认成 HTTP 504）。
	// RE2 没有 lookbehind，用 (?:^|[^\w,.]) 前缀 + 子组取码。
	retryableCodeRe = regexp.MustCompile(`(?:^|[^\w,.])(408|429|500|502|503|504)\b`)
	// nonRetryableCodeRe：客户端确定性错误。出现时只要没有可重试码就不重试；
	// 402 是 D 收敛新增（计费/用量问题，重试无意义且可能继续扣费）。
	nonRetryableCodeRe = regexp.MustCompile(`(?:^|[^\w,.])(400|401|402|403|404|422)\b`)
	// retryableKeywordRe：状态码之外的过载/网关超时表述。
	// overloaded 要整词：CLAUDE_CODE_OVERLOADED_RETRY 这样的变量名里
	// 也含 OVERLOADED（2026-11-27 cb851f84 的正常 turn 曾被误认）。
	retryableKeywordRe = regexp.MustCompile(`(?i)\boverloaded\b|gateway\s*time-?out|service unavailable|too many requests|rate[ _-]?limit`)
	// contextWindowVetoRe：上下文耗尽信号（D §3.1 否决规则）。命中时即使
	// 同时含 504/429 也不重试——输入本身有问题，重试也不会变。
	contextWindowVetoRe = regexp.MustCompile(`(?i)context\s+window|context\s+length|maximum\s+context|prompt\s+too\s+long|input\s+too\s+long|token\s+limit|exceeds[^.\n]{0,60}context`)
	// payloadTooLargeRe：413（payload_too_large），与上下文耗尽同属否决。
	payloadTooLargeRe = regexp.MustCompile(`\b413\b`)
	// budgetExhaustedRe：预算/配额/点数耗尽语义（F §4.3(a)，对标 OpenSail
	// 的 BudgetExhaustedError）。只认“耗尽语义”——budget/quota/credit
	// 附近 50 字符内有 exhausted/exceeded/depleted/insufficient 等词，
	// 或 insufficient_quota 这类下划线 token；裸提 budget/quota/credit
	// 不算，避免任务文本里的正常讨论被误判。
	budgetExhaustedRe = regexp.MustCompile(`(?i)(budget|quota|credits?)\b[^.\n]{0,50}\b(exhausted|exceeded|depleted|insufficient|over\s+limit|ran\s+out|out\s+of|no\s+longer)\b|\b(exhausted|exceeded|depleted|insufficient|out\s+of)\b[^.\n]{0,50}\b(budget|quota|credits?)\b|insufficient[_-]?quota|insufficient[_-]?credits?|quota[_-]?exceeded|budget[_-]?exceeded|credit[_-]?exceeded`)
	// silentGatewayCodeRe：L4 的 end_turn 零产出路径只认这四个瞬断码
	// （429/502/503/504）。500/408 仍只走 rejected/error 的旧路径：门面
	// 网关把上游故障统一翻成 502/503/504，裸 500 更可能是 agent 侧 bug，
	// 零产出时重试风险大于收益。
	silentGatewayCodeRe = regexp.MustCompile(`(?:^|[^\w,.])(429|502|503|504)\b`)
	// retryMarkerRe：pi-acp 适配器把 pi 的 auto_retry_start / auto_retry_end
	// 翻成 agent_message_chunk 文本（pi-acp-pkg.cjs 的 formatAutoRetryMessage
	// 与 "Retry finished, resuming."），是「本 turn 里发生过供应商瞬断重试」
	// 最直接的证据。
	retryMarkerRe = regexp.MustCompile(`(?i)retrying\s*\(\s*(?:attempt\s*)?\d+\s*/|retry\s+finished\b`)
	// providerEvidenceRe 在 ACP 行流里找 L4 证据片段（agent 文本、适配器
	// 状态提示、以及 response 的 error.message）。工具输出也在扫描范围内，
	// 但那种 turn 有 tool_call（sawToolCall），L4 判定不会触发。
	providerEvidenceRe = regexp.MustCompile(`(?i)(?:^|[^\w,.])(?:429|502|503|504)\b|\boverloaded\b|retrying\s*\(\s*(?:attempt\s*)?\d+\s*/|retry\s+finished\b`)
	// providerNoticeLineRe：适配器在供应商瞬断时输出的「状态提示」行。
	// 这些行不算实质产出（否则 pi 式序列「Retrying ×N → end_turn 零产出」
	// 会因为提示文本非空而永远不触发）。判定从严：只认行首的重试标记 /
	// "Retry finished"/"API Error: <code>"，正常回复里提到 503 不会命中。
	providerNoticeLineRe = regexp.MustCompile(`(?i)^(?:retrying\s*\(|retry\s+finished\b|api\s+error\s*:\s*(?:429|500|502|503|504)\b|(?:429|500|502|503|504)\s+[a-z]|queued\s+message\b|starting\s+queued\s+message\b)`)
	// retryAfterRe：errText 里机会性出现的 retry_after/retry-after 秒数
	// （D §3.3）。acp-remote 看不到 HTTP 响应头，这是唯一通道。
	retryAfterRe = regexp.MustCompile(`(?i)retry[-_]after\s*[:=]\s*(\d+)`)
)

// 扩容 B（12-04 证据）：两类「上游明确不让继续」的失败——freeblock 通知与
// billing 类 401/402/403。它们以前都会被归成「不可重试」然后静默放行，
// codeg 只看到 turn 正常结束（end_turn/empty），会话就死了。
const (
	// ProviderFatalFreeblock：网关 freeblock 通知（HTTP 200 正常返回）。
	ProviderFatalFreeblock = "provider_freeblock"
	// ProviderFatalBilling：计费/凭据/权限类确定性失败（401/402/403）。
	ProviderFatalBilling = "provider_billing_blocked"
)

var (
	// freeblockNoticeRe：freeblock 通知的三路判据（任一命中即认）：
	//   - id 前缀 chatcmpl-freeblock（HTTP 200 的 chat completions 形状）；
	//   - model=notice（通知型号，不是真模型）；
	//   - 正文「当前客户端不支持…」。
	freeblockNoticeRe = regexp.MustCompile(`(?i)chatcmpl-freeblock|"model"\s*:\s*"notice"|当前客户端不支持`)
	// billingStatusRe：错误形状下的 401/402/403（计费/凭据/权限类）。只在
	// 「像错误」的上下文里认：API Error: 前缀、status/status_code=、或状态码
	// 后紧跟标准原因词，避开正常回复里讨论 HTTP 403 的误判。
	billingStatusRe = regexp.MustCompile(`(?i)(?:api\s+error\s*:\s*|status(?:_code)?["']?\s*[:=]\s*)(401|402|403)\b|\b(401|402|403)\s+(?:unauthorized|payment\s+required|forbidden)\b`)
	// billingKeywordRe：不带状态码的计费/配额类确定性失败语义。
	billingKeywordRe = regexp.MustCompile(`(?i)insufficient[_-]?quota|insufficient[_-]?credits?|payment\s+required|\bbilling\b[^.\n]{0,40}\b(?:required|blocked|disabled|error|failed|issue|exhausted)\b`)
)

// ClassifyProviderFatal 判断一段文本是否属于「可见 fatal」类上游失败，返回
// 分类码（空串=不是）。判定只看文本，不改变 turn 级重试判定（重试判定仍然
// 认 401/402/403 为不可重试）；显形与停止重试循环由调用方做。
func ClassifyProviderFatal(text string) (string, bool) {
	if strings.TrimSpace(text) == "" {
		return "", false
	}
	if freeblockNoticeRe.MatchString(text) {
		return ProviderFatalFreeblock, true
	}
	if billingStatusRe.MatchString(text) || billingKeywordRe.MatchString(text) {
		return ProviderFatalBilling, true
	}
	return "", false
}

// providerFatalNotice 拼发给 codeg 的可见错误文本（agent_message_chunk）。
func providerFatalNotice(sessionID, code string) []byte {
	reason := "上游返回确定性失败，重试无意义"
	switch code {
	case ProviderFatalFreeblock:
		reason = "上游网关 freeblock（HTTP 200 通知：model=notice / chatcmpl-freeblock / 当前客户端不支持），本回合无法继续；请更换模型或升级客户端后重发"
	case ProviderFatalBilling:
		reason = "上游计费/凭据/权限类失败（401/402/403），自动重试无意义且可能继续扣费；请检查凭据、余额或配额后重发"
	}
	return AgentMessageChunk(sessionID, fmt.Sprintf("会话中断 (error_code=%s): %s", code, reason))
}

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

// isSubstantiveAgentText 判断一段 agent 文本是不是「实质产出」。
// 逐行看：去掉空行与适配器的状态提示行（重试标记 / "Retry finished" /
// "API Error: <code>" / 排队提示）后还剩非空内容，才算实质产出。
// 目的：pi 式死亡序列里唯一的「文本」就是
// "Retrying (attempt 1/3, waiting 4s)..." 这类提示，它非空但不是产出。
func isSubstantiveAgentText(text string) bool {
	for _, ln := range strings.Split(text, "\n") {
		ln = strings.TrimSpace(ln)
		if ln == "" {
			continue
		}
		if providerNoticeLineRe.MatchString(ln) {
			continue
		}
		return true
	}
	return false
}

// decideSilentEndTurnRetry 判定「end_turn + 零产出 + 供应商瞬断证据」是否
// 重试（L4）。agentText 是本 turn 累积的 agent 文本（否决判定用），
// evidence 是行流里命中的证据片段（判定用）。
//
// 判定顺序与 decideTurnRetry 一致：否决优先（上下文耗尽/413/预算耗尽），
// 然后不重试码（400/401/402/403/404/422）优先于可重试码，最后才是证据
// （429/502/503/504 → overloaded → pi 重试标记）。rule 一律带
// "end_turn_silent_" 前缀，便于日志里与旧路径（end_turn_text_504 / code:503）
// 区分。
func decideSilentEndTurnRetry(agentText, evidence string) turnRetryDecision {
	if strings.TrimSpace(evidence) == "" {
		return turnRetryDecision{rule: "no-signal"}
	}
	for _, s := range []string{agentText, evidence} {
		if contextWindowVetoRe.MatchString(s) {
			return turnRetryDecision{rule: "veto:context-window"}
		}
		if payloadTooLargeRe.MatchString(s) {
			return turnRetryDecision{rule: "veto:payload-too-large"}
		}
		if budgetExhaustedRe.MatchString(s) {
			return turnRetryDecision{rule: "veto:budget-exhausted"}
		}
	}
	if m := nonRetryableCodeRe.FindStringSubmatch(agentText + "\n" + evidence); m != nil {
		return turnRetryDecision{rule: "end_turn_silent_non-retryable:" + m[1]}
	}
	if m := silentGatewayCodeRe.FindStringSubmatch(evidence); m != nil {
		return turnRetryDecision{retry: true, rule: "end_turn_silent_code:" + m[1], cause: "HTTP " + m[1]}
	}
	if retryMarkerRe.MatchString(evidence) {
		return turnRetryDecision{retry: true, rule: "end_turn_silent_retry_marker", cause: "pi 重试标记"}
	}
	if m := retryableKeywordRe.FindString(evidence); m != "" {
		return turnRetryDecision{retry: true, rule: "end_turn_silent_keyword:" + normalizeRetryKeyword(m), cause: m}
	}
	return turnRetryDecision{rule: "no-signal"}
}

// turnRetryDecision 是 turn 级重试的一次判定：是否重试、命中规则、原因文本。
// rule 的取值（结构化日志用，D §5）：code:504、keyword:overloaded、
// retry-after:120、veto:context-window、veto:payload-too-large、
// veto:budget-exhausted、non-retryable:401、no-signal、not-failed。
type turnRetryDecision struct {
	retry bool
	rule  string
	cause string // 可重试原因（"HTTP 504" 或关键词），不可重试时为空
}

// decideTurnRetry 按 D §3.1 的判定顺序给一个已结束的 turn 定性：
//  1. 否决（上下文耗尽 / 413 / 预算耗尽）→ 停；
//  2. 可重试码（429|500|502|503|504|408）→ 重试；
//  3. 不重试码（400|401|402|403|404|422）→ 停；
//  4. 关键词（overloaded|gateway timeout|service unavailable|
//     too many requests|rate limit）→ 重试；
//  5. 其余 → 停（unknown 默认不重试，由 A 层事后兜底）。
//
// 注意：状态码用 FindStringSubmatch 取子组（m[1]），因为
// retryableCodeRe / nonRetryableCodeRe 带 (?:^|[^\w,.]) 前缀守卫，
// FindString 会把前导字符也带回来（" 504"），rule/cause 会多空格。
// end_turn 不走这里（decideTurnRetry 对 end_turn 返回 not-failed），
// 由 IsRetryableTurnFailure / ObserveServerLine 单独处理。
func decideTurnRetry(stopReason, errText string) turnRetryDecision {
	switch stopReason {
	case "rejected", "error":
	default:
		return turnRetryDecision{rule: "not-failed"}
	}
	if contextWindowVetoRe.MatchString(errText) {
		return turnRetryDecision{rule: "veto:context-window"}
	}
	if payloadTooLargeRe.MatchString(errText) {
		return turnRetryDecision{rule: "veto:payload-too-large"}
	}
	if budgetExhaustedRe.MatchString(errText) {
		return turnRetryDecision{rule: "veto:budget-exhausted"}
	}
	if m := retryableCodeRe.FindStringSubmatch(errText); m != nil {
		return turnRetryDecision{retry: true, rule: "code:" + m[1], cause: "HTTP " + m[1]}
	}
	if m := nonRetryableCodeRe.FindStringSubmatch(errText); m != nil {
		return turnRetryDecision{rule: "non-retryable:" + m[1]}
	}
	if m := retryableKeywordRe.FindString(errText); m != "" {
		return turnRetryDecision{retry: true, rule: "keyword:" + normalizeRetryKeyword(m), cause: m}
	}
	return turnRetryDecision{rule: "no-signal"}
}

// normalizeRetryKeyword 把命中的关键词统一成小写空格形式，供 rule= 用。
func normalizeRetryKeyword(m string) string {
	m = strings.ToLower(m)
	m = strings.ReplaceAll(m, "-", " ")
	return strings.Join(strings.Fields(m), " ")
}

// IsRetryableTurnFailure 判断一个已结束的 turn 是否值得重试。
//
// stopReason 为 "rejected"/"error"（turn 失败）时按 decideTurnRetry
// 判定（否决优先于可重试码）；"cancelled" 等一律不重试。
// 例外：stopReason 为 "end_turn" 时，只有 agent 文本含明确的 504 错误
// 信号才重试（isEndTurn504Text，Step 7，live 已证实）；此时调用方应
// 保证 errText 就是 agent 文本（ObserveServerLine 对 end_turn 传
// agent 文本，不传 combined）。
func IsRetryableTurnFailure(stopReason, errText string) bool {
	if stopReason == "end_turn" {
		return isEndTurn504Text(errText)
	}
	return decideTurnRetry(stopReason, errText).retry
}

// RetryableCause 返回 errText 里命中的可重试原因（"HTTP 504" 或关键词），
// 用于日志与"继续"prompt；空表示不可重试。
//
// stopReason 决定用哪套信号，必须与 IsRetryableTurnFailure 的判定一致
// （调用方须传判定用的同一份文本：end_turn 传 agent 文本，其余传
// combined）：
//   - end_turn：只有 isEndTurn504Text 的明确 504 信号才有 cause；
//   - rejected/error：与 decideTurnRetry 同一套判定（否决时 cause 为空）；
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
		return decideTurnRetry(stopReason, errText).cause
	default:
		return ""
	}
}

// deterministicTurnBackoff 返回第 attempt 次（从 1 计）重试的等待时长
// （D §3.2/§3.4：Omnara 式确定性抖动；不改 internal/session.Backoff，
// 传输层 WS 重连的 full-jitter 不动）。
//
// 标称值 min(cap, base·2^(attempt-1))，再乘 80–120% 的确定性抖动：
// 百分比由 FNV-1a(sessionID:attempt) 决定，同一会话同一 attempt 永远算出
// 同一等待时长，可复现、可单测、可从日志复核。默认 120s/480s 时等待区间
// 为第 1 次 96–144 秒、第 2 次 192–288 秒、第 3 次 384–576 秒，
// 总计 672–1008 秒，仍在 idle 1800 秒窗内。
func deterministicTurnBackoff(base, cap time.Duration, attempt int, sessionID string) time.Duration {
	if base <= 0 {
		base = DefaultTurnRetryConfig().BaseDelay
	}
	if cap < base {
		cap = base
	}
	if attempt < 1 {
		attempt = 1
	}
	nominal := base
	for i := 1; i < attempt; i++ {
		if nominal >= cap {
			nominal = cap
			break
		}
		nominal *= 2
		if nominal > cap {
			nominal = cap
		}
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(sessionID + ":" + strconv.Itoa(attempt)))
	pct := 80 + int(h.Sum32()%41) // 80–120
	return nominal * time.Duration(pct) / 100
}

// parseRetryAfterSeconds 从判定用 errText 里机会性解析 retry_after /
// retry-after 的秒数（D §3.3）。命中率预计很低（Claude 的 "API Error:
// 504" 文本通常不带这字段），但零成本；找不到时返回 false。
func parseRetryAfterSeconds(errText string) (int64, bool) {
	m := retryAfterRe.FindStringSubmatch(errText)
	if m == nil {
		return 0, false
	}
	n, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

// computeRetryDelay 算本次重试的等待时长与最终 rule：先取确定性退避，
// errText 里的 retry_after 若更大则取大者，但封顶 MaxDelay（D §3.3；
// Omnara 对 Retry-After 不设上限，bridge 必须封顶，否则一次
// retry_after=3600 会直接撑爆 idle 1800 秒窗口）。
// 只有 retry_after 真正决定了等待时长时 rule 才写成 retry-after:<秒>，
// 否则保持判定本身的 rule（code:504 / keyword:overloaded）。
func computeRetryDelay(cfg TurnRetryConfig, attempt int, sessionID, errText string, dec turnRetryDecision) (time.Duration, string) {
	delay := deterministicTurnBackoff(cfg.BaseDelay, cfg.MaxDelay, attempt, sessionID)
	rule := dec.rule
	if secs, ok := parseRetryAfterSeconds(errText); ok {
		eff := time.Duration(secs) * time.Second
		if eff > cfg.MaxDelay {
			eff = cfg.MaxDelay
		}
		if eff > delay {
			delay = eff
			rule = "retry-after:" + strconv.FormatInt(int64(eff/time.Second), 10)
		}
	}
	return delay, rule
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

// UnknownNoticeText 是 unknown 通知（A §3.6）：上一次执行在传输中断时
// 丢失联系，以下命令可能已经执行、结果未知。无清单时返回 ""，
// 调用方此时用 continuePromptText 的原有文案，不做任何改动（防回归）。
//
// 清单取自 transcript 尾部未闭合的 turn，可能不全——文本里写明这一点，
// agent 自查的第一步就是先读全 transcript 尾部再动手。
func UnknownNoticeText(items []string) string {
	if len(items) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("上一次执行在传输中断时丢失联系，以下命令**可能已经执行、结果未知**，请勿直接重做：")
	for _, it := range items {
		b.WriteString("\n- " + it)
	}
	b.WriteString("\n（清单取自 transcript 尾部未闭合的 turn，截至最后可见帧，可能不全；请先读全 transcript 尾部再动手。）")
	b.WriteString("请先只读核查（`git status`、相关文件是否存在与内容、相关进程是否还在），然后如实报告：哪些已完成、哪些未完成、哪些无法确认；只对确认未完成的做下一步；对无法确认的，说明你是怎么判断的，不要猜。")
	b.WriteString(" destructive 命令（删除、覆盖、提交、推送、部署）禁止在 unknown 状态下凭推测重做，须先报出计划等下一条指令。")
	return b.String()
}

// ContinuePromptTextWithUnknown 是带 unknown 清单的“继续”prompt：
// 有清单时 prompt 首段即 unknown 通知（A §3.6），再接原有继续文案；
// 无清单时与 continuePromptText 完全一致。
func ContinuePromptTextWithUnknown(cause string, unknown []string) string {
	base := continuePromptText(cause)
	if len(unknown) == 0 {
		return base
	}
	return UnknownNoticeText(unknown) + "\n\n" + base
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
	promptID      string            // 原 prompt 请求 id（原始 JSON）
	sessionID     string            // 当前会话 id
	traceID       string            // run 级 trace：决策日志带 trace=，便于按 run 归因
	pendingMethod map[string]string // 请求 id 原始 JSON -> method（只记 session/prompt 与 session/new）
	errText       strings.Builder   // 本 turn 累积的 agent 文本
	// L4：end_turn 零产出判定的 turn 内状态，每个 turn 开头/注入重试时重置。
	evidence                 strings.Builder // 本 turn 命中的供应商瞬断证据片段（429/502/503/504/overloaded/重试标记）
	sawToolCall              bool            // 本 turn 是否出现过 tool_call（实质产出）
	sawText                  bool            // 本 turn 是否出现过实质 agent 文本（实质产出）
	sawAgentText             bool
	usageSession             string
	contextUsed, contextSize int64
	attempts                 int    // 当前 prompt 已注入的重试次数
	held                     []byte // 扣住的 rejected 响应（重试排期中）
	heldID                   string // 扣住的响应的 id（原始 JSON）：注入 id 时放行要改回原 prompt id
	retryCause               string // 本次重试的原因
	timer                    *time.Timer
	gen                      int // 代际：每次放弃/新 prompt +1，过期定时器靠它认出自己已失效
	// migrateContinueAt 是最近一次迁移 continue 注入的时间（零值=从未注入）。
	// 扩容 A：注入后的头一个 empty 回合按「Pi 还在退避」处理，continue 前
	// 至少等 EmptyBackoffFloor，不要立刻再撞一次 empty。
	migrateContinueAt time.Time
	// providerFatal 是本 turn 识别出的「可见 fatal」分类（freeblock / billing，
	// 扩容 B）。非空时停止重试循环，并把可见错误文本发给 codeg，不得以
	// end_turn/empty 静默收尾。
	providerFatal   string
	fatalNoticeSent bool // 本 turn 已发过可见 fatal 文本（防重）
	// unknown 是已接受命令中断后的未闭合 tool_call 清单（A §3.6）：
	// 注入“继续”prompt 时首段即 unknown 通知。由 acp-remote 在首个
	// prompt 到达时从 ledger 读入；为空时注入文案与原来完全一致。
	unknown []string
	// onBeforeInject 在注入排期前调用：返回 false 即否决本次注入
	//（例如该 dispatch 已有完成收据），原响应直接放行。回调在状态机
	// 锁内调用，不得再调 TurnRetrier 的方法。
	onBeforeInject func(attempt int) bool
	// onRetryScheduled 在注入排期成功后调用（attempt 为本次次数）：
	// 调用方据此把 turn_retry 事件落盘。同样在锁内调用。
	onRetryScheduled func(attempt int, cause string)
	// resumePending 是迁移后补 continue prompt 的请求 id -> 原 prompt id。
	// 与 turn_retry 的预算无关（迁移不是重试），即使 Attempts=0 也要能改回
	// 原 id，否则 codeg 等不到那条 prompt 的响应。
	resumePending map[string]string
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
		resumePending: map[string]string{},
	}
}

func (t *TurnRetrier) disabled() bool { return t == nil || t.cfg.Attempts <= 0 }

// SetTraceID 记 run 级 trace（F §4.3(a)，对标 OpenSail 的 X-Tesslate-Run-Id）。
// 设置后 SCHEDULED/SKIP/OUTCOME/INJECT 决策日志都会带 trace=；未设置时不带。
// 由 cmd/acp-remote 在构造后调用（cfg.trace）。
func (t *TurnRetrier) SetTraceID(id string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.traceID = id
	t.mu.Unlock()
}

// SetUnknown 记 unknown 清单：注入“继续”prompt 时首段即 unknown 通知。
// 由 cmd/acp-remote 在首个 prompt 到达时从 ledger 读入；
// 清单为空时注入文案不变。
func (t *TurnRetrier) SetUnknown(items []string) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.unknown = append([]string(nil), items...)
	t.mu.Unlock()
}

// SetOnBeforeInject 注册注入前否决回调：返回 false 即否决本次注入，
// 原响应直接放行（例如该 dispatch 已有完成收据时不注入）。
// 回调在状态机锁内调用，不得再调 TurnRetrier 的方法。
func (t *TurnRetrier) SetOnBeforeInject(fn func(attempt int) bool) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.onBeforeInject = fn
	t.mu.Unlock()
}

// SetOnRetryScheduled 注册注入排期成功回调：调用方据此把 turn_retry
// 事件落盘（A §3.4：落盘先于注入，崩溃后恢复能查到）。
// 回调在状态机锁内调用，不得再调 TurnRetrier 的方法。
func (t *TurnRetrier) SetOnRetryScheduled(fn func(attempt int, cause string)) {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.onRetryScheduled = fn
	t.mu.Unlock()
}

// RestoreAttempts 从 ledger 恢复已注入次数（A §3.3 L3）：
// 只恢复次数，不恢复 held 响应；重启后的第一次重试视为新 turn 的重试，
// held 为空即不扣响应、直接注入。恢复后的次数计入预算：
// 已达上限时不再注入。n<=0 时不做任何事。
// 注意 v1 按 dispatch 恢复（不是按 turn）：resume 后的首个新 turn
// 会继承已耗尽的预算——宁可少重试一次，不多重试一次。
func (t *TurnRetrier) RestoreAttempts(n int) {
	if t == nil || n <= 0 {
		return
	}
	t.mu.Lock()
	if n > t.attempts {
		t.attempts = n
	}
	t.mu.Unlock()
}

// Attempts 返回当前 prompt 已注入的重试次数（测试与日志用）。
func (t *TurnRetrier) Attempts() int {
	if t == nil {
		return 0
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.attempts
}

// resetTurnStateLocked 清空 turn 内观察状态（新 prompt / 注入重试时）。
// 调用方持有 t.mu。
func (t *TurnRetrier) ResumeInterruptedTurn(cause, lastPrompt string) bool {
	if t == nil {
		return false
	}
	t.mu.Lock()
	if t.sessionID == "" || t.promptID == "" {
		t.mu.Unlock()
		return false
	}
	// 迁移接管的是原 prompt：之前若扣着一条失败响应，丢弃它（继续 turn
	// 的响应才是 codeg 要等的东西）。
	t.stopTimerLocked()
	t.held, t.heldID = nil, ""
	t.gen++
	t.attempts = 0
	t.retryCause = ""
	t.errText.Reset()
	t.resetTurnStateLocked()
	// 扩容 A：记下迁移 continue 刚注入的时刻。注入后的头一个 empty
	// 回合按「Pi 还在退避」处理，continue 前排到 ≥EmptyBackoffFloor。
	t.migrateContinueAt = time.Now()
	id := turnRetryIDPrefix + "migrate"
	rawID := strconv.Quote(id)
	t.pendingMethod[rawID] = "session/prompt"
	t.resumePending[rawID] = t.promptID
	sid := t.sessionID
	unknown := append([]string(nil), t.unknown...)
	traceSuffix := ""
	if t.traceID != "" {
		traceSuffix = " trace=" + t.traceID
	}
	t.mu.Unlock()

	text := ContinuePromptTextWithUnknown(cause, unknown)
	if p := strings.TrimSpace(lastPrompt); p != "" {
		if len(p) > 2000 {
			p = p[:2000] + "\n…（原文已截断）"
		}
		text += "\n\n原始任务（仅供定位，不要从头重做）：\n" + p
	}
	t.logf("TURN-RETRY-RESUME session=%s cause=%s%s", sid, cause, traceSuffix)
	if t.inject != nil {
		t.inject(buildContinuePrompt(id, sid, text))
	}
	return true
}

// observeResumeResponse 在 turn retry 关闭时也能把迁移 continue 的响应 id
// 改回原 prompt id。
func (t *TurnRetrier) observeResumeResponse(line []byte) []byte {
	resp, ok := parseServerResponse(line)
	if !ok {
		return line
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	orig, ok := t.resumePending[resp.id]
	if !ok {
		return line
	}
	delete(t.resumePending, resp.id)
	if rewritten := rewriteResponseID(line, resp.id, orig); rewritten != nil {
		return rewritten
	}
	return line
}

func (t *TurnRetrier) resetTurnStateLocked() {
	t.evidence.Reset()
	t.sawToolCall = false
	t.sawText = false
	t.sawAgentText = false
	t.providerFatal = ""
	t.fatalNoticeSent = false
}

// turnInPiAutoRetryBackoffLocked 报告本回合是否落在 Pi 自动重试的退避窗口内
// （扩容 A，12-05 证据）：
//   - 本回合转录里出现 Pi 适配器的重试标记（"Retrying (attempt N/M, waiting Ns)"
//     / "Retry finished, resuming."）：Pi 自己正等退避档重试同一个上游请求；
//   - 或本回合落在上次迁移 continue 注入后的 migrateContinueBackoffWindow 内：
//     刚接手的租约上 Pi 往往还在原退避里。
//
// 这两种情况下立刻注入 continue 只会再撞一次 empty，必须先等过 Pi 的退避档。
// 调用方持有 t.mu。
func (t *TurnRetrier) turnInPiAutoRetryBackoffLocked() bool {
	if retryMarkerRe.MatchString(t.errText.String()) || retryMarkerRe.MatchString(t.evidence.String()) {
		return true
	}
	if !t.migrateContinueAt.IsZero() && time.Since(t.migrateContinueAt) < migrateContinueBackoffWindow {
		return true
	}
	return false
}

// applyEmptyBackoffFloor 把 empty 回合在 Pi 退避窗口内的等待抬到
// cfg.EmptyBackoffFloor（默认 35s，覆盖 Pi 30s 退避档）。不在退避窗口内
// 时原样返回（普通 empty 仍用确定性退避）。
func applyEmptyBackoffFloor(cfg TurnRetryConfig, delay time.Duration, rule string, inPiBackoff bool) (time.Duration, string) {
	if !inPiBackoff {
		return delay, rule
	}
	if floor := cfg.emptyBackoffFloor(); delay < floor {
		return floor, rule + "+pi-backoff-floor"
	}
	return delay, rule
}

// emptyBudgetExhaustedText 是 empty 回合重试预算用尽后的可见错误文本
// （扩容 A：连续 empty 不得以 end_turn/empty 静默收尾）。
func emptyBudgetExhaustedText(attempts int) string {
	return fmt.Sprintf("会话中断 (error_code=empty_turn_exhausted): 连续 %d 次 empty 回合（Pi 自动重试退避窗口内已按 ≥35s 等待）仍无任何产出，已停止自动重试；请检查上游网关/模型状态后重发。", attempts)
}

// surfaceProviderFatalDisabled 是 turn 重试关闭（Attempts=0）时的显形路径：
// 识别到 freeblock/billing 类可见 fatal 时，在行前插一条可见错误文本。
// 本会话已显形过时返回 nil（防重）。
func (t *TurnRetrier) surfaceProviderFatalDisabled(line []byte) []byte {
	text := string(line)
	if chunk, ok := parseAgentMessageChunk(line); ok {
		text = chunk
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.fatalNoticeSent {
		return nil
	}
	code, ok := ClassifyProviderFatal(text)
	if !ok {
		return nil
	}
	t.providerFatal = code
	t.fatalNoticeSent = true
	t.logf("TURN-RETRY-VISIBLE-ERROR code=%s session=%s（turn 重试关闭，仍显形）", code, t.sessionID)
	return append(providerFatalNotice(t.sessionID, code), line...)
}

// detectProviderFatalLocked 识别这一行是否带「可见 fatal」信号（扩容 B）：
// freeblock 通知或 billing 类 401/402/403。首次命中时返回要写给 codeg 的
// 可见错误文本（可能带上已扣住的响应，避免 codeg 等不到响应）并在内部
// 停掉重试循环；其余情况返回 nil。调用方持有 t.mu。
func (t *TurnRetrier) detectProviderFatalLocked(raw []byte, text string) []byte {
	if t.providerFatal != "" {
		return nil
	}
	code, ok := ClassifyProviderFatal(text)
	if !ok {
		code, ok = ClassifyProviderFatal(string(raw))
	}
	if !ok {
		return nil
	}
	t.providerFatal = code
	out := providerFatalNotice(t.sessionID, code)
	if !t.fatalNoticeSent {
		t.fatalNoticeSent = true
		t.logf("TURN-RETRY-VISIBLE-ERROR code=%s session=%s attempts=%d（freeblock/billing 显形，停止重试循环）",
			code, t.sessionID, t.attempts)
	}
	// 停止重试循环：停定时器、作废已排期的注入、把扣住的响应放行，
	// 不把会话拖到「end_turn/empty 静默结束」。
	t.stopTimerLocked()
	t.gen++
	if held := t.takeHeldLocked(); held != nil {
		return append(out, held...)
	}
	return out
}

// observeTurnStateLocked 按行累计 L4 判定需要的 turn 状态：供应商瞬断
// 证据、是否出现过 tool_call、是否出现过实质 agent 文本。
// 证据从整个 ACP 行流取（agent 文本、适配器状态提示、response 的
// error.message 都覆盖），只留命中的片段，字节上限沿用 errTextCap。
// 工具输出里出现的 503 也会被收进来，但那种 turn 一定有 tool_call，
// L4 判定不会触发（与 TestTurnRetrierToolOutput504NotRetried 一致）。
// 调用方持有 t.mu。
func (t *TurnRetrier) observeTurnStateLocked(line []byte) {
	if bytes.Contains(line, []byte(`"usage_update"`)) {
		var msg struct {
			Method string `json:"method"`
			Params struct {
				SessionID string `json:"sessionId"`
				Update    struct {
					Kind string `json:"sessionUpdate"`
					Used int64  `json:"used"`
					Size int64  `json:"size"`
				} `json:"update"`
			} `json:"params"`
		}
		if json.Unmarshal(line, &msg) == nil && msg.Method == "session/update" &&
			msg.Params.SessionID == t.sessionID && msg.Params.Update.Kind == "usage_update" &&
			msg.Params.Update.Used >= 0 && msg.Params.Update.Size > 0 {
			t.usageSession = msg.Params.SessionID
			t.contextUsed, t.contextSize = msg.Params.Update.Used, msg.Params.Update.Size
		}
	}
	if !t.sawToolCall && (bytes.Contains(line, []byte(`"tool_call"`)) || bytes.Contains(line, []byte(`"tool_call_update"`))) {
		t.sawToolCall = true
	}
	if t.evidence.Len() >= errTextCap {
		return
	}
	m := providerEvidenceRe.Find(line)
	if m == nil {
		return
	}
	ev := strings.TrimSpace(string(m))
	if ev == "" {
		return
	}
	if rem := errTextCap - t.evidence.Len(); len(ev) > rem {
		ev = ev[:rem]
	}
	t.evidence.WriteString(ev)
	t.evidence.WriteByte('\n')
}

// ObserveClientLine 处理一行客户端发来的原始行。返回需要立即转发给 codeg
// 的行（仅在放弃待重试时为扣住的响应），其余返回 nil。
// 调用方须把返回的行绕开 turnRetryWriter 直接写给下游，否则它会被再次扣住。
func (t *TurnRetrier) ObserveClientLine(line []byte) []byte {
	if t == nil {
		return nil
	}
	if t.disabled() {
		// 重试关闭时仍要记 prompt/session：迁移后的 continue prompt 不是
		// turn 重试，但它必须能改回原 prompt id（conv 1819）。
		if req, ok := parseClientRequest(line); ok {
			t.mu.Lock()
			switch req.method {
			case "session/prompt":
				t.promptID = req.id
				// 新的 turn：清掉上一 turn 的显形状态（扩容 B）。
				t.providerFatal = ""
				t.fatalNoticeSent = false
				if req.sessionID != "" {
					t.sessionID = req.sessionID
				}
			case "session/new":
				if req.sessionID != "" {
					t.sessionID = req.sessionID
				}
			}
			t.mu.Unlock()
		}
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
		t.resetTurnStateLocked()
		t.attempts = 0
		t.retryCause = ""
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
func (t *TurnRetrier) ObserveServerLine(line []byte) (out []byte) {
	if t == nil {
		return line
	}
	if t.disabled() {
		// 扩容 B：显形与重试开关无关——重试关闭时 freeblock/billing 类失败
		// 仍要发可见错误文本，不能静默放行 end_turn/empty。
		if surfaced := t.surfaceProviderFatalDisabled(line); surfaced != nil {
			return surfaced
		}
		return t.observeResumeResponse(line)
	}
	if text, ok := parseAgentMessageChunk(line); ok {
		t.mu.Lock()
		t.sawAgentText = t.sawAgentText || strings.TrimSpace(text) != ""
		if t.errText.Len() < errTextCap {
			if rem := errTextCap - t.errText.Len(); len(text) > rem {
				text = text[:rem]
			}
			t.errText.WriteString(text)
			t.errText.WriteByte('\n')
		}
		t.observeTurnStateLocked(line)
		if isSubstantiveAgentText(text) {
			t.sawText = true
		}
		// 扩容 B：agent 文本里出现 freeblock 通知 / billing 类确定性
		// 失败时立即显形，并停掉重试循环（不再扣响应、不再注入）。
		released := t.detectProviderFatalLocked(line, text)
		t.mu.Unlock()
		if released != nil {
			return append(released, line...)
		}
		return line
	}
	resp, ok := parseServerResponse(line)
	if !ok {
		t.mu.Lock()
		t.observeTurnStateLocked(line)
		released := t.detectProviderFatalLocked(line, string(line))
		t.mu.Unlock()
		if released != nil {
			return append(released, line...)
		}
		return line
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.observeTurnStateLocked(line)
	// 扩容 B：freeblock / billing 类确定性失败统一显形为可见 fatal，
	// 不得以 end_turn/empty 静默收尾。
	t.detectProviderFatalLocked(line, string(line))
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
	// 扩容 B：识别到 freeblock / billing 类确定性失败后不再进入任何重试
	// 分支：本次响应原样放行（若尚未发过可见错误文本，先补一条），
	// 绝不以 end_turn/empty 静默收尾。
	if code, fatal := ClassifyProviderFatal(combined); fatal && t.providerFatal == "" {
		t.providerFatal = code
		t.logf("TURN-RETRY-VISIBLE-ERROR code=%s session=%s attempts=%d（响应文本判定）", code, t.sessionID, t.attempts)
	}
	if t.providerFatal != "" {
		var out []byte
		if !t.fatalNoticeSent {
			t.fatalNoticeSent = true
			out = providerFatalNotice(t.sessionID, t.providerFatal)
		}
		t.stopTimerLocked()
		t.gen++
		t.held, t.heldID = nil, ""
		// 留可观测日志：显形不等于静默，SKIP/OUTCOME 照旧要能查到（rule= 仍写
		// 底层判定规则，另加 fatal= 标记显形分类）。
		fatalTrace := ""
		if t.traceID != "" {
			fatalTrace = " trace=" + t.traceID
		}
		fatalRule := decideTurnRetry(stopReason, combined).rule
		t.logf("TURN-RETRY-SKIP stopReason=%s rule=%s fatal=%s session=%s%s（可见 fatal，不重试）",
			stopReason, fatalRule, t.providerFatal, t.sessionID, fatalTrace)
		t.logf("TURN-RETRY-OUTCOME skipped attempts=%d/%d session=%s rule=%s fatal=%s%s",
			t.attempts, t.cfg.Attempts, t.sessionID, fatalRule, t.providerFatal, fatalTrace)
		if injected && t.promptID != "" {
			if rewritten := rewriteResponseID(line, resp.id, t.promptID); rewritten != nil {
				return append(out, rewritten...)
			}
		}
		return append(out, line...)
	}
	// end_turn 只按 agent 文本判定（不含 errMsg）：响应 error.message
	// 里可能带陈旧的 turn 中错误，而 turn 本身已成功（见文件头注释）。
	// 其余 stopReason 沿用 combined（含 errMsg）。
	// end_turn 的 504 信号走 isEndTurn504Text（Step 7，live 已证实）；
	// L4 再加一条「零产出 + 瞬断证据」；rejected/error 走 decideTurnRetry
	// （Tier 1 收敛判定：否决优先）。
	var dec turnRetryDecision
	form := "rejected"
	// emptyInPiBackoff：本回合 empty 是否落在 Pi 自动重试退避窗口内（扩容 A）。
	emptyInPiBackoff := false
	if stopReason == "end_turn" {
		if isEndTurn504Text(t.errText.String()) {
			dec = turnRetryDecision{retry: true, rule: "end_turn_text_504", cause: "HTTP 504"}
			form = "end_turn_text_504"
		} else if !t.sawToolCall && !t.sawText {
			// L4：零产出 turn。只有真的出现瞬断证据才重试；证据为空时
			// 保持旧行为（not-failed，正常放行），不打扰正常的空 turn。
			dec = decideSilentEndTurnRetry(t.errText.String(), t.evidence.String())
			if dec.retry {
				form = "end_turn_silent_gateway_error"
			}
		} else {
			dec = turnRetryDecision{rule: "not-failed"}
		}
	} else if stopReason == "empty" {
		dec = turnRetryDecision{rule: "empty-with-output"}
		if !t.sawText && !t.sawToolCall {
			dec = turnRetryDecision{retry: true, rule: "empty-turn", cause: "empty turn"}
			// 扩容 A：empty 回合的重试要感知 Pi 自动重试退避。
			// 注意判定看 sawText（实质产出）而不是 sawAgentText（任何文本）：
			// 12-05 证据里退避期 empty 回合唯一的「文本」就是适配器的
			// "Retrying (attempt 1/3, waiting 30s)..." 状态提示，它不算产出；
			// 用 sawAgentText 会把本回合误判成有产出、永不重试。
			emptyInPiBackoff = t.turnInPiAutoRetryBackoffLocked()
			// floor(size * 0.9) without multiplying the full int64 size.
			threshold := t.contextSize/10*9 + t.contextSize%10*9/10
			if t.sessionID != "" && t.usageSession == t.sessionID && t.contextUsed > threshold {
				dec = turnRetryDecision{rule: "veto:context-usage>90%"}
				text := fmt.Sprintf("上下文用量已超过 90%%（%d/%d），请先压缩上下文或新建会话后继续。", t.contextUsed, t.contextSize)
				defer func() { out = append(AgentMessageChunk(t.sessionID, text), out...) }()
			}
		}
	} else {
		dec = decideTurnRetry(stopReason, combined)
	}
	limit := t.cfg.Attempts
	if stopReason == "empty" {
		// 扩容 A：empty 回合有界重试 ≤3 次（配置更小时以配置为准）。
		limit = min(limit, EmptyRetryLimit)
	}
	traceSuffix := ""
	if t.traceID != "" {
		traceSuffix = " trace=" + t.traceID
	}
	if dec.retry && t.attempts < limit {
		if t.sessionID == "" {
			// 没有 sessionId 拼不出“继续”prompt：不扣，直接放行。
			t.logf("TURN-RETRY-SKIP stopReason=%s cause=%s rule=%s%s（无 sessionId）", stopReason, dec.cause, dec.rule, traceSuffix)
			t.logf("TURN-RETRY-OUTCOME skipped attempts=%d/%d session=%s rule=%s%s",
				t.attempts, t.cfg.Attempts, t.sessionID, dec.rule, traceSuffix)
			return line
		}
		if t.onBeforeInject != nil && !t.onBeforeInject(t.attempts+1) {
			// 注入前否决（A §3.3 L3：该 turn 已有收据，或 ledger 恢复的
			// attempts 已达上限）：原响应直接放行，不扣、不排期。
			t.logf("TURN-RETRY-SKIP stopReason=%s cause=%s rule=%s session=%s%s（注入前否决）",
				stopReason, dec.cause, dec.rule, t.sessionID, traceSuffix)
			t.logf("TURN-RETRY-OUTCOME skipped attempts=%d/%d session=%s rule=%s%s",
				t.attempts, t.cfg.Attempts, t.sessionID, dec.rule, traceSuffix)
			return line
		}
		t.attempts++
		t.retryCause = dec.cause
		t.held = append([]byte(nil), line...)
		t.heldID = resp.id
		delay, rule := computeRetryDelay(t.cfg, t.attempts, t.sessionID, combined, dec)
		delay, rule = applyEmptyBackoffFloor(t.cfg, delay, rule, emptyInPiBackoff)
		gen := t.gen
		t.timer = time.AfterFunc(delay, func() { t.fireRetry(gen) })
		t.logf("TURN-RETRY-SCHEDULED attempt=%d/%d delay=%s stopReason=%s cause=%s rule=%s form=%s session=%s%s",
			t.attempts, limit, delay, stopReason, dec.cause, rule, form, t.sessionID, traceSuffix)
		if t.onRetryScheduled != nil {
			// 落盘先于注入（A §3.4）：崩溃后恢复能查到这次排期。
			t.onRetryScheduled(t.attempts, dec.cause)
		}
		return nil
	}
	if dec.retry && t.attempts >= limit {
		// 预算用尽：原 rejected 放行（重试 turn 的放行要改回原 id）。
		// 扩容 A：empty 回合预算用尽时不得以 empty 静默收尾——先发一条可见
		// 错误文本，再把原响应放行。
		var notice []byte
		if stopReason == "empty" {
			notice = AgentMessageChunk(t.sessionID, emptyBudgetExhaustedText(t.attempts))
			t.logf("TURN-RETRY-VISIBLE-ERROR code=empty_turn_exhausted attempts=%d/%d session=%s%s",
				t.attempts, limit, t.sessionID, traceSuffix)
		}
		if injected {
			rewritten := rewriteResponseID(line, resp.id, t.promptID)
			if rewritten == nil {
				t.logf("TURN-RETRY-ID-REWRITE-MISS id=%s（原样放行）", resp.id)
				return append(notice, line...)
			}
			t.logf("TURN-RETRY-OUTCOME exhausted attempts=%d/%d session=%s rule=%s%s",
				t.attempts, t.cfg.Attempts, t.sessionID, dec.rule, traceSuffix)
			return append(notice, rewritten...)
		}
		t.logf("TURN-RETRY-OUTCOME exhausted attempts=%d/%d session=%s rule=%s%s",
			t.attempts, t.cfg.Attempts, t.sessionID, dec.rule, traceSuffix)
		return append(notice, line...)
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
		if stopReason == "end_turn" {
			// 重试 turn 以 end_turn 结束：这次重试救了 turn。
			t.logf("TURN-RETRY-OUTCOME saved attempts=%d/%d session=%s%s",
				t.attempts, t.cfg.Attempts, t.sessionID, traceSuffix)
		} else {
			t.logf("TURN-RETRY-OUTCOME skipped attempts=%d/%d session=%s rule=%s%s",
				t.attempts, t.cfg.Attempts, t.sessionID, dec.rule, traceSuffix)
		}
		return rewritten
	}
	// 原 prompt 的响应：成功或不可重试/预算用尽，原样放行。
	// 原 prompt 的响应：成功或不可重试/预算用尽，原样放行。
	// 留一行判定日志：否则“不可重试”与“根本没走到判定”无法区分。
	t.logf("TURN-RETRY-NO-RETRY stopReason=%s cause=%s retryable=%v attempts=%d/%d session=%v errTextLen=%d injected=%v",
		stopReason, dec.cause, dec.retry, t.attempts, t.cfg.Attempts, t.sessionID != "", len(combined), injected)
	// 失败 turn 才记 SKIP（成功 turn 不是“跳过”，只是没有重试可做）；
	// 每次 turn 结束都记一条 OUTCOME，闭环“重试是否救了 turn”。
	if stopReason == "rejected" || stopReason == "error" {
		t.logf("TURN-RETRY-SKIP stopReason=%s cause=%s rule=%s session=%s%s",
			stopReason, dec.cause, dec.rule, t.sessionID, traceSuffix)
	}
	t.logf("TURN-RETRY-OUTCOME skipped attempts=%d/%d session=%s rule=%s%s",
		t.attempts, t.cfg.Attempts, t.sessionID, dec.rule, traceSuffix)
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
	unknown := append([]string(nil), t.unknown...)
	traceSuffix := ""
	if t.traceID != "" {
		traceSuffix = " trace=" + t.traceID
	}
	t.errText.Reset()
	t.resetTurnStateLocked()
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
	line := buildContinuePrompt(id, sid, ContinuePromptTextWithUnknown(cause, unknown))
	t.logf("TURN-RETRY-INJECT attempt=%d session=%s cause=%s%s", attempt, sid, cause, traceSuffix)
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
