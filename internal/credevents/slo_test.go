package credevents

import (
	"context"
	"strings"
	"testing"
	"time"
)

// §1.2 bytes 归因 SLO 判定：cred-traffic 此前只打印数字、无阈值判定、无
// 超线退出码。EvaluateTrafficSLO 是纯评估函数，口径：
//   - broker bytes = traffic.git 行 bytes_in+bytes_out 窗口总量；默认门
//     1MB/60m（现行流量门 broker 60m <1MB），>= 阈值 FAIL，窗口非 60m
//     时阈值按窗口时长等比缩放；
//   - 归因完整率按扣除合法无归因行后的分母算（见 stats.go 豁免口径），
//     低于下限 FAIL；
//   - 无行/窗口未知/归因无可归因样本 = UNKNOWN，永不判 PASS（missing≠0）。

const sloTestBaseMS = int64(1_767_225_600_000) // 2026-01-01T00:00:00Z

func sloStats(windowMS, requests, bytesIn, bytesOut, lane, laneExempt, repo, repoExempt int64) TrafficStats {
	return TrafficStats{
		SinceMS:  sloTestBaseMS,
		UntilMS:  sloTestBaseMS + windowMS,
		Requests: requests,
		BytesIn:  bytesIn,
		BytesOut: bytesOut,
		Attribution: TrafficAttribution{
			Lane: lane, LaneExempt: laneExempt,
			Repo: repo, RepoExempt: repoExempt,
		},
	}
}

func TestTrafficSLO(t *testing.T) {
	policy := DefaultTrafficSLOPolicy()
	if policy.MaxBytes != 1_000_000 || policy.WindowMS != 60*60*1000 {
		t.Fatalf("default policy = %+v, want 1MB/60m 现行流量门", policy)
	}
	const hourMS = int64(60 * 60 * 1000)

	cases := []struct {
		name   string
		stats  TrafficStats
		policy TrafficSLOPolicy
		want   SLOVerdict
	}{
		// 阈值边界两侧：>= 阈值 FAIL（现行门 broker >=1MB 不得扩并发）。
		{"bytes just under limit passes",
			sloStats(hourMS, 10, 1, 999_998, 10, 0, 10, 0), policy, SLOPass},
		{"bytes at limit fails",
			sloStats(hourMS, 10, 1, 999_999, 10, 0, 10, 0), policy, SLOFail},
		{"bytes over limit fails",
			sloStats(hourMS, 10, 500_000, 500_001, 10, 0, 10, 0), policy, SLOFail},
		// 阈值可配。
		{"custom max bytes at limit fails",
			sloStats(hourMS, 10, 40, 60, 10, 0, 10, 0),
			TrafficSLOPolicy{MaxBytes: 100, WindowMS: hourMS, MinLaneAttributionPct: 95, MinRepoAttributionPct: 95}, SLOFail},
		{"custom max bytes under limit passes",
			sloStats(hourMS, 10, 40, 59, 10, 0, 10, 0),
			TrafficSLOPolicy{MaxBytes: 100, WindowMS: hourMS, MinLaneAttributionPct: 95, MinRepoAttributionPct: 95}, SLOPass},
		// 窗口缩放：2h 窗口限额 2MB，30m 窗口限额 500KB。
		{"two hour window scales limit up",
			sloStats(2*hourMS, 10, 0, 1_500_000, 10, 0, 10, 0), policy, SLOPass},
		{"two hour window at scaled limit fails",
			sloStats(2*hourMS, 10, 0, 2_000_000, 10, 0, 10, 0), policy, SLOFail},
		{"half hour window scales limit down",
			sloStats(hourMS/2, 10, 0, 500_000, 10, 0, 10, 0), policy, SLOFail},
		// 归因完整率低于下限 FAIL（bytes 再小也 FAIL）。
		{"lane attribution below floor fails",
			sloStats(hourMS, 100, 0, 100, 90, 0, 100, 0), policy, SLOFail},
		{"repo attribution below floor fails",
			sloStats(hourMS, 100, 0, 100, 100, 0, 94, 0), policy, SLOFail},
		{"attribution exactly at floor passes",
			sloStats(hourMS, 100, 0, 100, 95, 0, 95, 0), policy, SLOPass},
		// unknown-token 等合法无 lane 行从分母扣除，不拉低完整率。
		{"exempt lane rows deducted from denominator",
			sloStats(hourMS, 100, 0, 100, 90, 10, 100, 0), policy, SLOPass},
		{"exempt repo rows deducted from denominator",
			sloStats(hourMS, 100, 0, 100, 100, 0, 90, 10), policy, SLOPass},
		// 豁免不掩盖可归因行的缺失：85/(100-10)=94.4% < 95% 仍 FAIL。
		{"exempt does not excuse attributable gaps",
			sloStats(hourMS, 100, 0, 100, 85, 10, 100, 0), policy, SLOFail},
		// 无样本/窗口无行 = UNKNOWN，不判 PASS（missing≠0）。
		{"no rows is unknown not pass",
			sloStats(hourMS, 0, 0, 0, 0, 0, 0, 0), policy, SLOUnknown},
		{"unknown window is unknown",
			TrafficStats{Requests: 10, BytesOut: 100,
				Attribution: TrafficAttribution{Lane: 10, Repo: 10}}, policy, SLOUnknown},
		// 全部行豁免：归因维度无可归因样本，UNKNOWN（bytes 本身在限内）。
		{"all lane rows exempt is unknown",
			sloStats(hourMS, 5, 0, 100, 0, 5, 5, 0), policy, SLOUnknown},
		// FAIL 压过 UNKNOWN：bytes 超线时不因归因未知降级。
		{"bytes fail outranks attribution unknown",
			sloStats(hourMS, 5, 0, 1_000_000, 0, 5, 5, 0), policy, SLOFail},
		// 非法 policy 不判 PASS。
		{"invalid policy is unknown",
			sloStats(hourMS, 10, 0, 100, 10, 0, 10, 0),
			TrafficSLOPolicy{MaxBytes: 0, WindowMS: hourMS}, SLOUnknown},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := EvaluateTrafficSLO(tc.stats, tc.policy)
			if got.Verdict != tc.want {
				t.Fatalf("verdict = %s, want %s (reasons=%v)", got.Verdict, tc.want, got.Reasons)
			}
			if len(got.Reasons) == 0 {
				t.Fatal("verdict without reasons")
			}
			// 盲区必须随判定一起标注：direct-fetch/api/ai bytes 不在账内。
			joined := strings.Join(got.BlindSpots, " ")
			for _, plane := range []string{"direct-fetch", "api", "ai"} {
				if !strings.Contains(joined, plane) {
					t.Fatalf("blind spots %q missing %q", joined, plane)
				}
			}
		})
	}

	// 判定结果携带可复核数字：总量、缩放后限额、实际窗口、调整后归因率。
	t.Run("result carries auditable numbers", func(t *testing.T) {
		got := EvaluateTrafficSLO(sloStats(2*hourMS, 100, 300_000, 1_200_000, 90, 10, 100, 0), policy)
		if got.Verdict != SLOPass || got.BytesTotal != 1_500_000 || got.BytesLimit != 2_000_000 ||
			got.WindowMS != 2*hourMS || got.Requests != 100 {
			t.Fatalf("result = %+v", got)
		}
		if got.LaneAttributionPct != 100 || got.RepoAttributionPct != 100 {
			t.Fatalf("adjusted attribution = lane %.1f repo %.1f, want 100/100",
				got.LaneAttributionPct, got.RepoAttributionPct)
		}
	})

	// 集成：真实 traffic.git 行经 TrafficStatsFor 聚合后判定。合法无
	// lane 行（token-invalid/token-missing/bad-request 路由失败）与合法
	// 无 repo 行（bad-request）进豁免计数；有 code 但可归因却缺 lane
	// 的行不豁免。
	t.Run("seeded rows exempt counting", func(t *testing.T) {
		base := time.UnixMilli(sloTestBaseMS).UTC()
		st, _ := openTemp(t, base)
		ctx := context.Background()
		rows := []Event{
			{TS: sloTestBaseMS, Event: "traffic.git", Lane: "lane-a", Repo: "acme/repo", Op: "fetch", Decision: "allow", BytesOut: 100},
			{TS: sloTestBaseMS + 1, Event: "traffic.git", Repo: "acme/repo", Op: "fetch", Decision: "deny", Code: "token-invalid", BytesOut: 10},
			{TS: sloTestBaseMS + 2, Event: "traffic.git", Repo: "acme/repo", Op: "fetch", Decision: "deny", Code: "token-missing", BytesOut: 10},
			{TS: sloTestBaseMS + 3, Event: "traffic.git", Decision: "deny", Code: "bad-request", BytesOut: 10},
			// 可归因却缺 lane（repo 已知、非豁免 code）：不豁免。
			{TS: sloTestBaseMS + 4, Event: "traffic.git", Repo: "acme/repo", Op: "push", Decision: "deny", Code: "ref-not-allowed", BytesOut: 10},
		}
		for i, e := range rows {
			e.Actor = "lane"
			if _, err := st.AppendEvent(ctx, e); err != nil {
				t.Fatalf("seed %d: %v", i, err)
			}
		}
		stats, err := st.TrafficStatsFor(ctx, TrafficQuery{
			SinceMS: sloTestBaseMS, UntilMS: sloTestBaseMS + hourMS,
		})
		if err != nil {
			t.Fatal(err)
		}
		// lane: 1 有归因 + 3 豁免（token-invalid/token-missing/bad-request）
		// + 1 可归因缺失；repo: 4 有归因 + 1 豁免（bad-request）。
		if stats.Attribution.Lane != 1 || stats.Attribution.LaneExempt != 3 ||
			stats.Attribution.Repo != 4 || stats.Attribution.RepoExempt != 1 {
			t.Fatalf("attribution = %+v, want lane=1 exempt=3 repo=4 exempt=1", stats.Attribution)
		}
		// lane 调整后 1/(5-3)=50% < 95%：bytes 在限内也必须 FAIL。
		if got := EvaluateTrafficSLO(stats, policy); got.Verdict != SLOFail {
			t.Fatalf("verdict = %s reasons=%v, want FAIL on lane attribution", got.Verdict, got.Reasons)
		}
	})
}
