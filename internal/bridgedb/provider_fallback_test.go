package bridgedb

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
)

// provider-fallback S1/S3/S4/S8: Decide 结果落 DB 持久事件(summary_json),
// ReadProviderFallbackLatest 新鲜窗内分类 ok/degraded/all_down, 缺失=no_data,
// 过期=stale(UNKNOWN 不报旧 effective 为 ok)。
func TestProviderFallbackPersistAndRead(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, Role: "test", NoRegister: true})
	if err != nil { t.Fatal(err) }
	defer st.Close()
	// S8 未注入: 无 tick => no_data, 非 error
	got, err := ReadProviderFallbackLatest(ctx, path, 1000000, DefaultChannelProbeMaxAgeMS)
	if err != nil || got.Status != "no_data" { t.Fatalf("no_data want, got %+v err=%v", got, err) }
	pf := &ProviderFallbackState{Primary: "gptload", Effective: "cpa", Action: "dispatch",
		Degraded: true, Rejected: []string{"gptload:rate_limited"},
		Event: "provider_fallback_effective=cpa", GeneratedAtMS: 1000000}
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "pf-1",
		StartedAtMS: 999000, FinishedAtMS: 1000000,
		SummaryJSON: MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf)}); err != nil { t.Fatal(err) }
	got, err = ReadProviderFallbackLatest(ctx, path, 1001000, DefaultChannelProbeMaxAgeMS)
	if err != nil || got.Status != "degraded" || got.Effective != "cpa" || got.Primary != "gptload" ||
		!strings.Contains(got.Event, "provider_fallback_effective=cpa") {
		t.Fatalf("degraded want, got %+v err=%v", got, err)
	}
	// S2 过期 >5m => stale
	got, _ = ReadProviderFallbackLatest(ctx, path, 1000000+DefaultChannelProbeMaxAgeMS+1, DefaultChannelProbeMaxAgeMS)
	if got.Status != "stale" { t.Fatalf("stale want, got %+v", got) }
	// S3 全挂
	pf2 := &ProviderFallbackState{Primary: "gptload", Action: "no_dispatch", Alert: true,
		Event: "provider_all_down=1", GeneratedAtMS: 2000000}
	if err := st.RecordChannelProbeTick(ctx, ChannelProbeTick{TickID: "pf-2",
		StartedAtMS: 1999000, FinishedAtMS: 2000000,
		SummaryJSON: MarshalChannelProbeSummaryJSONWithFallback(nil, nil, pf2)}); err != nil { t.Fatal(err) }
	got, _ = ReadProviderFallbackLatest(ctx, path, 2001000, DefaultChannelProbeMaxAgeMS)
	if got.Status != "all_down" || !got.Alert { t.Fatalf("all_down want, got %+v", got) }
	// prev 读取(ticker 恢复判定用, 无新鲜窗)
	prev, found, err := st.LatestProviderFallback(ctx)
	if err != nil || !found || prev.Action != "no_dispatch" { t.Fatalf("prev %+v found=%v err=%v", prev, found, err) }
}
