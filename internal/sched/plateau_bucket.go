// 唤醒令牌桶：持续 1 个 / wake_rate_s，桶深 wake_burst。
//
// 令牌桶必须跨进程共享：acp-remote / bridge 的每次派发都是新进程，内存里
// 的计数器看不见彼此。状态落在 sched-admission.json，用 updateJSON 的
// flock + 原子重命名串行化；文件损坏/写失败按“放行”处理（令牌桶是节流
// 提示，不应把唤醒卡死），但账本准入仍然照常生效。
package sched

import (
	"time"
)

type tokenFile struct {
	Version     int     `json:"version"`
	Tokens      float64 `json:"tokens"`
	UpdatedAtMS int64   `json:"updated_at_ms"`
}

type tokenConsume struct {
	ok     bool
	tokens float64
	wait   time.Duration
}

// refillLocked 把上次状态按经过时间补充到桶深上限，返回补充后的令牌数。
func refillTokens(tokens float64, updatedMS int64, burst int, rate time.Duration, now time.Time) float64 {
	if updatedMS <= 0 {
		return float64(burst)
	}
	elapsed := now.Sub(time.UnixMilli(updatedMS))
	if elapsed < 0 {
		elapsed = 0
	}
	if rate <= 0 {
		return float64(burst)
	}
	tokens += elapsed.Seconds() / rate.Seconds()
	if tokens > float64(burst) {
		tokens = float64(burst)
	}
	if tokens < 0 {
		tokens = 0
	}
	return tokens
}

// consumeToken 原子地补充并消费 1 个令牌。无令牌时不消费，返回需要等待
// 到下一个令牌的时间。
func (l *AdmissionLedger) consumeToken(now time.Time) tokenConsume {
	p := l.Policy
	burst := p.wakeBurst()
	rate := p.wakeRate()
	if l.Path == "" {
		// 无持久化路径：进程内无法跨调用共享，直接按“满桶”放行。
		return tokenConsume{ok: true, tokens: float64(burst - 1)}
	}
	out := tokenConsume{}
	err := updateJSON(l.Path, &tokenFile{Version: 1}, func(v any) error {
		f := v.(*tokenFile)
		if f.Version == 0 {
			f.Version = 1
		}
		tokens := refillTokens(f.Tokens, f.UpdatedAtMS, burst, rate, now)
		if tokens < 1 {
			out.ok = false
			out.tokens = tokens
			out.wait = time.Duration((1 - tokens) * float64(rate))
			if out.wait < 0 {
				out.wait = 0
			}
			// 即使没消费也把补充结果写回，避免下次重复计算同一段时间。
			f.Tokens = tokens
			f.UpdatedAtMS = now.UnixMilli()
			return nil
		}
		f.Tokens = tokens - 1
		f.UpdatedAtMS = now.UnixMilli()
		out.ok = true
		out.tokens = f.Tokens
		return nil
	})
	if err != nil {
		// 状态文件不可用：放行，避免唤醒被 I/O 故障卡死。
		l.logger().Warn("sched wake token bucket unavailable, failing open",
			"event", "sched_token_bucket", "path", l.Path, "err", err.Error())
		return tokenConsume{ok: true, tokens: float64(burst - 1)}
	}
	return out
}

// bucketStatus 只读地返回当前令牌余量（含按时间补充），不消费。
func (l *AdmissionLedger) bucketStatus(now time.Time) float64 {
	p := l.Policy
	burst := p.wakeBurst()
	rate := p.wakeRate()
	if l.Path == "" {
		return float64(burst)
	}
	var f tokenFile
	if err := readJSON(l.Path, &f); err != nil {
		return float64(burst)
	}
	return refillTokens(f.Tokens, f.UpdatedAtMS, burst, rate, now)
}
