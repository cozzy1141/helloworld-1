package sched

import (
	"strings"
	"testing"
	"time"
)

// churn 时 adapter 计数每校准窗口 ±小量抖动（session 启停），状态本身
// 未变（source/mem/fallback 均正常、ledger 同一 64MB 档），校准 INFO
// 不应每窗口一条：只打首条 + 至多一条汇总。计数跨档（量级变化）
// 仍须重新打，精确计数仍在日志字段里。
func TestPlateauCalibrationCountChurnSuppressed(t *testing.T) {
	p := plateauTestPolicy()
	logger, buf := captureLogger()
	l := NewAdmissionLedger("", p)
	l.Logger = logger
	now := time.Unix(1_800_000_000, 0)

	// 稳态 adapter、RSS 小：计数 10~13 时 ledger 30~39MB，恒在同一
	// 64MB 档内，隔离“精确计数进键”这一个变量。
	usage := func(n int) LocalUsage {
		adapters := make([]AdapterProc, n)
		for i := range adapters {
			adapters[i] = AdapterProc{PID: 1000 + i, StartTicks: uint64(i + 1), AgeS: 600, RSSMB: 3}
		}
		return ledgerUsage(2000, adapters...)
	}
	fullLines := func() int {
		return strings.Count(buf.String(), `"msg":"sched admission ledger calibrated"`)
	}

	counts := []int{10, 11, 10, 12, 11, 13, 10, 11, 12, 10, 11, 10, 13, 12, 11, 10, 11, 12, 10, 11}
	for i, n := range counts {
		l.Status(usage(n), 150, now.Add(time.Duration(i)*p.calibrateEvery()))
	}
	if got := fullLines(); got != 1 {
		t.Fatalf("计数 churn %d 窗口应只打 1 条完整校准日志，实际 %d 条:\n%s", len(counts), got, buf.String())
	}
	if got := strings.Count(buf.String(), `"event":"sched_admission_calibrate"`); got > 2 {
		t.Fatalf("计数 churn 应 ≤2 行校准日志（首条+汇总），实际 %d 行:\n%s", got, buf.String())
	}

	// 计数跨档（10 档 → 20 档，ledger 仍同档）是量级变化，必须再打，
	// 且字段带精确计数。
	l.Status(usage(20), 150, now.Add(time.Duration(len(counts))*p.calibrateEvery()))
	if got := fullLines(); got != 2 {
		t.Fatalf("计数跨档应再打 1 条完整校准日志，实际共 %d 条:\n%s", got, buf.String())
	}
	if !strings.Contains(buf.String(), `"adapters":20`) {
		t.Fatalf("跨档日志应带精确计数 adapters=20:\n%s", buf.String())
	}

	// 分桶边界抖动（19↔20）也不能恢复刷屏：与上次已打计数比容差，
	// 而不是与固定档位边界比。
	for i, n := range []int{19, 20, 19, 21, 20, 19} {
		l.Status(usage(n), 150, now.Add(time.Duration(len(counts)+1+i)*p.calibrateEvery()))
	}
	if got := fullLines(); got != 2 {
		t.Fatalf("边界抖动不应再打完整校准日志，实际共 %d 条:\n%s", got, buf.String())
	}
}

// fallback 计数 0↔1 每窗口抖动（单个 adapter 的 RSS 采样时有时无）
// 同样是 churn：完整日志 ≤2 条（首条 Info + 真出现首条 Warn），
// 不能因 fallback>0 布尔翻键每窗口一条。真出现仍须 Warn 可见；
// 持续恢复、再次出现、量级变化仍须重新打完整日志。
func TestPlateauCalibrationFallbackChurnSuppressed(t *testing.T) {
	p := plateauTestPolicy()
	logger, buf := captureLogger()
	l := NewAdmissionLedger("", p)
	l.Logger = logger
	now := time.Unix(1_800_000_000, 0)

	// 10 个稳态 adapter、RSS=15：fallback=0 时 ledger=150MB，
	// fallback=k 时 ledger=150+kMB（记账 16 vs 实测 15），k≤6 恒在
	// 同一 64MB 档内，隔离 fallback 这一个变量。
	usage := func(fallback int) LocalUsage {
		adapters := make([]AdapterProc, 10)
		for i := range adapters {
			rss := int64(15)
			if i < fallback {
				rss = 0
			}
			adapters[i] = AdapterProc{PID: 1000 + i, StartTicks: uint64(i + 1), AgeS: 600, RSSMB: rss}
		}
		return ledgerUsage(2000, adapters...)
	}
	// 完整日志 = 校准事件行 − 汇总行（汇总 Warn 时 msg 同为 fallback）。
	fullLines := func() int {
		return strings.Count(buf.String(), `"event":"sched_admission_calibrate"`) -
			strings.Count(buf.String(), `"summary":true`)
	}
	step := 0
	drive := func(fallback, windows int) {
		for i := 0; i < windows; i++ {
			l.Status(usage(fallback), 150, now.Add(time.Duration(step)*p.calibrateEvery()))
			step++
		}
	}

	// 0↔1 抖动 20 窗口。
	for i := 0; i < 20; i++ {
		drive(i%2, 1)
	}
	if got := fullLines(); got > 2 {
		t.Fatalf("fallback 0↔1 抖动 20 窗口完整日志应 ≤2 条，实际 %d 条:\n%s", got, buf.String())
	}
	if !strings.Contains(buf.String(), `"fallback":"book"`) ||
		!strings.Contains(buf.String(), `"level":"WARN"`) {
		t.Fatalf("fallback 真出现首条 Warn 不能丢:\n%s", buf.String())
	}

	// 持续恢复（连续 0）须重新打完整日志，带 sample_failures=0。
	before := fullLines()
	drive(0, 3)
	if got := fullLines(); got != before+1 {
		t.Fatalf("fallback 持续恢复应再打 1 条完整日志，实际共 %d 条（前 %d）:\n%s", got, before, buf.String())
	}

	// 恢复后再次出现：新一轮真出现，立即 Warn。
	before = fullLines()
	drive(1, 1)
	if got := fullLines(); got != before+1 {
		t.Fatalf("fallback 再次出现应立即再打 1 条完整日志，实际共 %d 条（前 %d）:\n%s", got, before, buf.String())
	}

	// 量级变化 1→6（同 ledger 档）须打，字段带精确数；6→7 微抖不打。
	before = fullLines()
	drive(6, 1)
	if got := fullLines(); got != before+1 || !strings.Contains(buf.String(), `"sample_failures":6`) {
		t.Fatalf("fallback 量级变化 1→6 应再打 1 条且带 sample_failures=6，实际共 %d 条（前 %d）:\n%s", got, before, buf.String())
	}
	drive(7, 3)
	if got := fullLines(); got != before+1 {
		t.Fatalf("fallback 6→7 微抖不应再打完整日志，实际共 %d 条:\n%s", got, buf.String())
	}
}
