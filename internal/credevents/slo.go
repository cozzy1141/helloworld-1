package credevents

import "fmt"

// Traffic SLO 判定（§1.2 bytes 归因/SLO）：cred-traffic 此前只打印数字，
// 无阈值判定、无超线退出码，流量门（broker 60m <1MB）靠人肉读数。
// EvaluateTrafficSLO 是纯评估函数：输入 TrafficStats 聚合 + policy，输出
// PASS/FAIL/UNKNOWN 与逐项理由行；CLI（bridge db cred-traffic -slo）只
// 负责取数、打印与退出码映射。
//
// 口径：
//   - broker bytes = 窗口内 traffic.git 行 bytes_in+bytes_out 总量（两个
//     方向都经 broker/宿主网卡）。默认门 1MB/60m 是现行流量门（broker
//     60m >=1MB 不得扩并发），故 >= 阈值 FAIL、< 阈值才 PASS。实际窗口
//     非 policy 窗口时阈值按时长等比缩放（2h 窗口限额 2MB）。
//   - 归因完整率按扣除合法无归因行后的分母算（豁免口径见
//     TrafficAttribution）：lane/repo 任一调整后完整率低于下限 FAIL。
//     下限默认 95% 是本判定新设口径（非既有门），可配；扣除豁免后仍
//     缺失的都是可归因却没记上的行，属埋点缺陷，5% 容忍只吸收噪声。
//   - 无行、窗口未知（since/until 未双边给出）、归因维度无可归因样本
//     （全部行豁免）、policy 非法 = UNKNOWN，永不判 PASS（missing≠0）。
//     聚合顺序 FAIL > UNKNOWN > PASS：已证超线不因另一维度未知降级。
//   - 盲区：只有 git relay 写 traffic.git 行；direct-fetch（执行端直连
//     GitHub）、api、ai 三个平面的 bytes 不在本账内，判定只覆盖 broker
//     git 面。BlindSpots 随结果一起输出，防把 PASS 读成全流量 PASS。

// SLOVerdict is the three-state traffic SLO outcome. UNKNOWN is a verdict,
// not an absence of one: it must never be read as PASS.
type SLOVerdict string

const (
	SLOPass    SLOVerdict = "PASS"
	SLOFail    SLOVerdict = "FAIL"
	SLOUnknown SLOVerdict = "UNKNOWN"
)

// Default traffic SLO policy values. MaxBytes/WindowMS encode the standing
// traffic gate (broker 60m < 1MB); the attribution floor is new with this
// evaluation and deliberately configurable.
const (
	DefaultTrafficSLOMaxBytes          = 1_000_000
	DefaultTrafficSLOWindowMS          = 60 * 60 * 1000
	DefaultTrafficSLOMinAttributionPct = 95.0
)

// TrafficSLOBlindSpots names the byte planes traffic.git does not ledger.
var TrafficSLOBlindSpots = []string{
	"direct-fetch bytes not in traffic.git ledger (executor fetches GitHub directly)",
	"api relay bytes not in traffic.git ledger",
	"ai relay bytes not in traffic.git ledger",
}

// TrafficSLOPolicy is the configurable SLO threshold set. MaxBytes is the
// broker byte budget per WindowMS; attribution floors are percentages of
// attributable (non-exempt) rows that must carry lane/repo.
type TrafficSLOPolicy struct {
	MaxBytes              int64   `json:"max_bytes"`
	WindowMS              int64   `json:"window_ms"`
	MinLaneAttributionPct float64 `json:"min_lane_attribution_pct"`
	MinRepoAttributionPct float64 `json:"min_repo_attribution_pct"`
}

// DefaultTrafficSLOPolicy returns the standing-gate policy: 1MB/60m broker
// bytes, 95% adjusted lane/repo attribution floors.
func DefaultTrafficSLOPolicy() TrafficSLOPolicy {
	return TrafficSLOPolicy{
		MaxBytes:              DefaultTrafficSLOMaxBytes,
		WindowMS:              DefaultTrafficSLOWindowMS,
		MinLaneAttributionPct: DefaultTrafficSLOMinAttributionPct,
		MinRepoAttributionPct: DefaultTrafficSLOMinAttributionPct,
	}
}

// TrafficSLOResult is one SLO evaluation with the auditable numbers behind
// the verdict. LaneAttributionPct/RepoAttributionPct are the exempt-adjusted
// completeness rates, or -1 when that dimension had no attributable sample
// (unknown, not 0%). BytesLimit is MaxBytes scaled to the actual window,
// or 0 when the window is unknown.
type TrafficSLOResult struct {
	Verdict            SLOVerdict       `json:"verdict"`
	Policy             TrafficSLOPolicy `json:"policy"`
	Requests           int64            `json:"requests"`
	BytesTotal         int64            `json:"bytes_total"`
	BytesIn            int64            `json:"bytes_in"`
	BytesOut           int64            `json:"bytes_out"`
	BytesLimit         int64            `json:"bytes_limit"`
	WindowMS           int64            `json:"window_ms"`
	LaneAttributionPct float64          `json:"lane_attribution_pct"`
	RepoAttributionPct float64          `json:"repo_attribution_pct"`
	Reasons            []string         `json:"reasons"`
	BlindSpots         []string         `json:"blind_spots"`
}

// EvaluateTrafficSLO judges one TrafficStats window against policy. It is
// pure: no I/O, no clock; the caller supplies explicit since/until bounds
// in the stats (an open-ended window cannot be rate-judged and yields
// UNKNOWN for the bytes dimension).
func EvaluateTrafficSLO(st TrafficStats, policy TrafficSLOPolicy) TrafficSLOResult {
	res := TrafficSLOResult{
		Verdict:            SLOPass,
		Policy:             policy,
		Requests:           st.Requests,
		BytesTotal:         st.BytesIn + st.BytesOut,
		BytesIn:            st.BytesIn,
		BytesOut:           st.BytesOut,
		LaneAttributionPct: -1,
		RepoAttributionPct: -1,
		BlindSpots:         append([]string{}, TrafficSLOBlindSpots...),
	}
	fail := func(format string, args ...any) {
		res.Verdict = SLOFail
		res.Reasons = append(res.Reasons, "FAIL "+fmt.Sprintf(format, args...))
	}
	unknown := func(format string, args ...any) {
		if res.Verdict == SLOPass {
			res.Verdict = SLOUnknown
		}
		res.Reasons = append(res.Reasons, "UNKNOWN "+fmt.Sprintf(format, args...))
	}
	pass := func(format string, args ...any) {
		res.Reasons = append(res.Reasons, "PASS "+fmt.Sprintf(format, args...))
	}

	if policy.MaxBytes <= 0 || policy.WindowMS <= 0 ||
		policy.MinLaneAttributionPct < 0 || policy.MinLaneAttributionPct > 100 ||
		policy.MinRepoAttributionPct < 0 || policy.MinRepoAttributionPct > 100 {
		unknown("invalid policy %+v", policy)
		return res
	}
	if st.Requests <= 0 {
		unknown("no traffic.git rows in window (missing is not zero bytes)")
		return res
	}

	// Bytes dimension: rate against the scaled limit. Both window bounds
	// must be explicit; an open-ended aggregate has no rate.
	if st.SinceMS > 0 && st.UntilMS > st.SinceMS {
		res.WindowMS = st.UntilMS - st.SinceMS
		res.BytesLimit = int64(float64(policy.MaxBytes) * float64(res.WindowMS) / float64(policy.WindowMS))
		if res.BytesTotal >= res.BytesLimit {
			fail("broker bytes %d (in=%d out=%d) >= limit %d per %dms window (policy %d bytes/%dms)",
				res.BytesTotal, st.BytesIn, st.BytesOut, res.BytesLimit, res.WindowMS,
				policy.MaxBytes, policy.WindowMS)
		} else {
			pass("broker bytes %d (in=%d out=%d) < limit %d per %dms window (policy %d bytes/%dms)",
				res.BytesTotal, st.BytesIn, st.BytesOut, res.BytesLimit, res.WindowMS,
				policy.MaxBytes, policy.WindowMS)
		}
	} else {
		unknown("window bounds not explicit (since_ms=%d until_ms=%d); byte rate cannot be judged",
			st.SinceMS, st.UntilMS)
	}

	// Attribution dimensions: completeness over attributable rows only.
	for _, dim := range []struct {
		name               string
		attributed, exempt int64
		floor              float64
		dst                *float64
	}{
		{"lane", st.Attribution.Lane, st.Attribution.LaneExempt, policy.MinLaneAttributionPct, &res.LaneAttributionPct},
		{"repo", st.Attribution.Repo, st.Attribution.RepoExempt, policy.MinRepoAttributionPct, &res.RepoAttributionPct},
	} {
		attributable := st.Requests - dim.exempt
		if attributable <= 0 {
			unknown("%s attribution: all %d rows exempt, no attributable sample", dim.name, st.Requests)
			continue
		}
		pct := 100 * float64(dim.attributed) / float64(attributable)
		*dim.dst = pct
		if pct < dim.floor {
			fail("%s attribution %.1f%% (%d/%d attributable, %d exempt) < floor %.1f%%",
				dim.name, pct, dim.attributed, attributable, dim.exempt, dim.floor)
		} else {
			pass("%s attribution %.1f%% (%d/%d attributable, %d exempt) >= floor %.1f%%",
				dim.name, pct, dim.attributed, attributable, dim.exempt, dim.floor)
		}
	}
	return res
}
