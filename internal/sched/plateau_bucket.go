// 唤醒令牌桶 + 在途预留的持久化状态。
//
// 令牌桶必须跨进程共享：acp-remote / bridge 的每次派发都是新进程，内存里
// 的计数器看不见彼此。状态落在 sched-admission.json，用 updateJSON 的
// flock + 原子重命名串行化。
//
// 同一个文件里还存“在途预留”（刚准入、进程还没出现在 /proc 的派发）。
// 账本的在途成本 = 实时 adapter 成本 + 未过期预留；没有预留的话，同一瞬间
// 的多个派发会各自扫到空账本、同时放行，正好绕开平台期门。准入的
// “读预留 + 判门 + 写预留/扣令牌”必须在一次 flock 内完成。
//
// 文件损坏/写失败按“放行”处理（避免 I/O 故障把全部工作卡死），但会记日志。
package sched

import (
	"fmt"
	"sync/atomic"
	"time"
)

// reservationTTL 覆盖“准入成功 → adapter 出现在 /proc”的窗口。取校准
// 间隔的 2 倍（默认 30s），比进程启动慢很多的异常情况由实时扫描兜底。
const reservationMaxEntries = 256

var reservationSeq atomic.Uint64

type reservation struct {
	ID        string `json:"id,omitempty"`
	Kind      string `json:"kind"`
	CostMB    int64  `json:"cost_mb"`
	CreatedMS int64  `json:"created_ms"`
	ExpiresMS int64  `json:"expires_ms"`
}

type ledgerFile struct {
	Version         int           `json:"version"`
	Tokens          float64       `json:"tokens"`
	TokensUpdatedMS int64         `json:"tokens_updated_ms"`
	Reservations    []reservation `json:"reservations,omitempty"`
}

type tokenConsume struct {
	ok     bool
	tokens float64
	wait   time.Duration
}

func (l *AdmissionLedger) reservationTTL() time.Duration {
	ttl := l.currentPolicy().calibrateEvery() * 2
	if ttl < 10*time.Second {
		ttl = 10 * time.Second
	}
	return ttl
}

// refillTokens 把上次状态按经过时间补充到桶深上限。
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

// pruneReservations 原地删除过期预留，返回剩余预留的成本合计与数量。
func pruneReservations(f *ledgerFile, now time.Time) (int64, int) {
	nowMS := now.UnixMilli()
	keep := f.Reservations[:0]
	var total int64
	for _, r := range f.Reservations {
		if r.ExpiresMS > 0 && nowMS >= r.ExpiresMS {
			continue
		}
		if r.CostMB <= 0 {
			continue
		}
		keep = append(keep, r)
		total += r.CostMB
	}
	f.Reservations = keep
	return total, len(keep)
}

// mutateState 在进程内互斥或跨进程 flock 下修改状态文件。
func (l *AdmissionLedger) mutateState(fn func(*ledgerFile)) error {
	if l.Path == "" {
		l.stateMu.Lock()
		defer l.stateMu.Unlock()
		if !l.memLoaded {
			l.memState = ledgerFile{Version: 1}
			l.memLoaded = true
		}
		fn(&l.memState)
		return nil
	}
	return updateJSON(l.Path, &ledgerFile{Version: 1}, func(v any) error {
		fn(v.(*ledgerFile))
		return nil
	})
}

// readState 读取状态副本；文件不存在/损坏时返回空状态（等同满桶、无预留）。
func (l *AdmissionLedger) readState() ledgerFile {
	if l.Path == "" {
		l.stateMu.Lock()
		defer l.stateMu.Unlock()
		if !l.memLoaded {
			return ledgerFile{Version: 1}
		}
		f := l.memState
		f.Reservations = append([]reservation(nil), f.Reservations...)
		return f
	}
	var f ledgerFile
	if err := readJSON(l.Path, &f); err != nil {
		return ledgerFile{Version: 1}
	}
	return f
}

// reserveAndConsume 在锁内判断在途门限，并为本次准入写预留（唤醒同时扣
// 令牌）。返回拒绝原因 / 本次之前的在途合计 / 本次之前的平台期数。
func (l *AdmissionLedger) reserveAndConsume(req AdmitRequest, liveMB int64, livePlateau int,
	baseMB, costMB int64, now time.Time) (reason, msg string, ledgerMB int64, plateauN int, tok tokenConsume, resID string) {
	p := l.currentPolicy()
	burst := p.wakeBurst()
	rate := p.wakeRate()
	gate := p.gateMB()
	ledgerMB, plateauN = liveMB, livePlateau
	err := l.mutateState(func(f *ledgerFile) {
		if f.Version == 0 {
			f.Version = 1
		}
		resMB, resN := pruneReservations(f, now)
		ledgerMB = liveMB + resMB
		plateauN = livePlateau + resN
		if baseMB-(liveMB+resMB)-costMB < gate {
			reason = AdmitReasonPlateauBudget
			msg = fmt.Sprintf("投影可用 %dMB（在途 %dMB）− 本次 %dMB < 门 %dMB",
				baseMB-(liveMB+resMB), liveMB+resMB, costMB, gate)
			return
		}
		if req.Kind == AdmissionKindWake {
			tokens := refillTokens(f.Tokens, f.TokensUpdatedMS, burst, rate, now)
			if tokens < 1 {
				reason = AdmitReasonTokenBucket
				msg = fmt.Sprintf("唤醒令牌桶空（余量 %.2f，每 %s 补 1 个，桶深 %d）",
					tokens, rate, burst)
				tok = tokenConsume{ok: false, tokens: tokens,
					wait: time.Duration((1 - tokens) * float64(rate))}
				if tok.wait < 0 {
					tok.wait = 0
				}
				// 即使没消费也写回补充结果，避免重复计算同一段时间。
				f.Tokens = tokens
				f.TokensUpdatedMS = now.UnixMilli()
				return
			}
			f.Tokens = tokens - 1
			f.TokensUpdatedMS = now.UnixMilli()
			tok = tokenConsume{ok: true, tokens: f.Tokens}
		}
		if len(f.Reservations) >= reservationMaxEntries {
			// 预留表异常膨胀：丢掉最旧的一半，账本仍有实时扫描兜底。
			f.Reservations = append([]reservation(nil), f.Reservations[len(f.Reservations)/2:]...)
		}
		id := fmt.Sprintf("%d-%d", now.UnixNano(), reservationSeq.Add(1))
		f.Reservations = append(f.Reservations, reservation{
			ID: id, Kind: req.Kind, CostMB: costMB,
			CreatedMS: now.UnixMilli(), ExpiresMS: now.Add(l.reservationTTL()).UnixMilli(),
		})
		resID = id
		tok.ok = true
	})
	if err != nil {
		l.logger().Warn("sched admission state unavailable, failing open",
			"event", "sched_admission_state", "path", l.Path, "err", err.Error())
		return "", "", liveMB, livePlateau, tokenConsume{ok: true, tokens: float64(burst)}, ""
	}
	if reason != "" {
		return reason, msg, ledgerMB, plateauN, tok, ""
	}
	return "", "", ledgerMB, plateauN, tok, resID
}

// ReleaseReservation 删除一条在途预留。Decide 在“准入通过、但最终决定排队/
// 失败”时调用，避免幽灵预留占着账本 30s。
func (l *AdmissionLedger) ReleaseReservation(id string) {
	if id == "" {
		return
	}
	err := l.mutateState(func(f *ledgerFile) {
		for i, r := range f.Reservations {
			if r.ID == id {
				f.Reservations = append(f.Reservations[:i], f.Reservations[i+1:]...)
				return
			}
		}
	})
	if err != nil {
		l.logger().Warn("sched admission reservation release failed",
			"event", "sched_admission_reservation", "id", id, "err", err.Error())
	}
}

// bucketStatus 只读地返回当前令牌余量（含按时间补充），不消费。
func (l *AdmissionLedger) bucketStatus(now time.Time) float64 {
	f := l.readState()
	p := l.currentPolicy()
	return refillTokens(f.Tokens, f.TokensUpdatedMS, p.wakeBurst(), p.wakeRate(), now)
}

// reservationStatus 只读地返回未过期预留的成本合计 / 数量。
func (l *AdmissionLedger) reservationStatus(now time.Time) (int64, int) {
	f := l.readState()
	return pruneReservations(&f, now)
}
