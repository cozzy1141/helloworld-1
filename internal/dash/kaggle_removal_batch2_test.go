package dash

import (
	"encoding/json"
	"strings"
	"testing"
)

// kaggle-removal batch2: overview / db_read_shadow / pool 枚举三面。
// S1 happy: overview JSON 无 kaggle 池/字样，历史 kaggle 卡不进聚合。
// S2 boundary: 历史 kaggle 卡/会话兼容读不崩、不产生新行。
// S3 error: 配置残留 kaggle:active / off 回滚口不复活。
// S4 wiring: aggregateOverview/ParsePoolModes/shadow 真入口命中。
// S5 regression: colab/local/device 池与聚合不变。
// S6 behavior: 概览池清单可指认 colab/local/device，无 kaggle chip。
// S7 lifecycle: 移除后三面无残留，恢复须新决策（配置改不回）。
// S8 presentation: 无 kaggle 数据不显 Error/NoData 残留信封。
func TestKaggleRemovalBatch2OverviewNoPool(t *testing.T) {
	ov := aggregateOverview([]Backend{
		{Name: "colab-a", RuntimeKind: "colab", URL: "http://127.0.0.1:19001", OK: true, Sessions: 1, SessionsObserved: true, MaxSessions: 2},
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: true, Sessions: 5, SessionsObserved: true, MaxSessions: 2},
		{Name: "local-a", Local: true, OK: true, Sessions: 1, SessionsObserved: true, MaxSessions: 2},
	})
	raw, err := json.Marshal(ov)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "kaggle") {
		t.Fatalf("overview JSON 残留 kaggle: %s", raw)
	}
	if len(ov.Pools) != 3 {
		t.Fatalf("pools=%d want 3 (colab/local/device): %+v", len(ov.Pools), ov.Pools)
	}
	if ov.Total != 2 || ov.Sessions != 2 {
		t.Fatalf("历史 kaggle 卡不得进聚合 total=%d sessions=%d", ov.Total, ov.Sessions)
	}
}

func TestKaggleRemovalBatch2ConfigCannotRevive(t *testing.T) {
	for _, cfg := range []string{"kaggle:active", "kaggle=cold_standby", "off", "none", ""} {
		if got := ParsePoolModes(cfg).Mode(removedProviderKey); got != SourceModeDisabled {
			t.Fatalf("cfg %q kaggle mode=%s want disabled (不复活)", cfg, got)
		}
	}
	if got := (PoolModes{removedProviderKey: SourceModeActive}).Mode("provider_status.kaggle"); got != SourceModeDisabled {
		t.Fatalf("provider_status.kaggle mode=%s want disabled", got)
	}
	envs := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "provider_status.kaggle", Expected: true, Status: DataSourceStatusNoData},
		{Source: "three_pool.kaggle", Expected: true, Status: DataSourceStatusError},
		{Source: "provider_status.colab", Expected: true, Status: DataSourceStatusOK},
	}, PoolModes{removedProviderKey: SourceModeActive})
	for _, e := range envs {
		if strings.Contains(e.Source, "kaggle") {
			t.Fatalf("kaggle 信封残留: %+v", envs)
		}
	}
	if len(envs) != 1 {
		t.Fatalf("envs=%d want 1: %+v", len(envs), envs)
	}
}

func TestKaggleRemovalBatch2ShadowPools(t *testing.T) {
	if isShadowPool(removedProviderKey) {
		t.Fatal("kaggle 不得是 shadow 池")
	}
	if pool, ok := shadowSessionPool("kaggle-1", map[string]string{}); ok {
		t.Fatalf("历史 kaggle 会话不得归池: %s", pool)
	}
	rep := unknownPoolsReport("", nil, 1000, "db path empty")
	raw, err := json.Marshal(rep.Pools)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "kaggle") {
		t.Fatalf("shadow pools 残留 kaggle: %s", raw)
	}
	if len(rep.Pools) != 2 {
		t.Fatalf("shadow pools=%d want 2 (colab/local)", len(rep.Pools))
	}
}

func TestKaggleRemovalBatch2NilModesDropEachKaggleEnvelope(t *testing.T) {
	for _, src := range []string{"provider_status.kaggle", "three_pool.kaggle"} {
		got := normalizeDataSourceModes([]DataSourceEnvelope{
			{Source: src, Expected: true, Status: DataSourceStatusNoData},
			{Source: "provider_status.colab", Expected: true, Status: DataSourceStatusOK},
		}, nil)
		if len(got) != 1 || got[0].Source != "provider_status.colab" {
			t.Fatalf("nil modes 应删 %s 信封: %+v", src, got)
		}
	}
}
