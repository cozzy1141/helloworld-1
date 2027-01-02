package dash

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// providerStatusEnvelopeFixture 构造 Refresh 用的 provider-status 目录：
// includeColab/includeKaggle 控制对应文件是否落盘（缺失即真实不存在）。
func providerStatusEnvelopeFixture(t *testing.T, includeColab, includeKaggle bool) (*Collector, int64) {
	t.Helper()
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	now := time.Now().Unix()
	leasePath := filepath.Join(dir, "colab-lease.json")
	writeFile(t, leasePath, fmt.Sprintf(`{"version":1,"leases":[
		{"backend":"colab-a","account":"cozy","id":"l-a","status":"active","role":"active","expires_at":%d}]}`,
		now+3600))
	statusDir := filepath.Join(dir, "provider-status")
	if includeColab {
		writeProviderStatus(t, statusDir, "colab.json", fmt.Sprintf(
			`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[`+
				`{"name":"colab-a","state":"healthy","health_ok":true,`+
				`"sessions":{"active":2,"max":4}}],"events":[]}`, now-120))
	}
	if includeKaggle {
		writeProviderStatus(t, statusDir, "kaggle.json", fmt.Sprintf(
			`{"provider":"kaggle","kind":"leased","updated_at":%d,"backends":[`+
				`{"name":"kaggle-a","state":"healthy","health_ok":true,`+
				`"sessions":{"active":2,"max":4}}],"events":[]}`, now-60))
	}
	cfg := Config{
		History:           5,
		SchedPolicyPath:   policy,
		LeasesPath:        leases,
		ColabLeasePath:    leasePath,
		ProviderStatusDir: statusDir,
	}
	isolateColabStatePaths(t, &cfg)
	return New(loadRouter(t, ""), cfg), now
}

func TestProviderStatusEnvelopeMissingColabPoolNotOK(t *testing.T) {
	c, _ := providerStatusEnvelopeFixture(t, false, true)
	snap := c.Refresh(context.Background())
	if snap.Overview == nil {
		t.Fatal("Refresh 必须带 overview")
	}

	colab := overviewPoolByName(t, snap.Overview, OverviewPoolColab)
	if !colab.DataSourceMissing || colab.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("缺 colab.json 时概览池必须显式 missing: %+v", colab)
	}

	agg := envelopeBySource(t, snap.DataSources, "provider_status")
	if agg.Status == DataSourceStatusOK {
		t.Fatalf("缺 colab 池时 provider_status 聚合不得为 ok: %+v", agg)
	}
	if agg.Status != DataSourceStatusNoData {
		t.Fatalf("缺池聚合应为 no_data（缺失≠0）: %+v", agg)
	}
	if !agg.Expected || agg.Scope == "" {
		t.Fatalf("聚合信封必须带 expected 与口径: %+v", agg)
	}
	if !strings.Contains(agg.Detail, "missing=colab") {
		t.Fatalf("聚合明细应指出缺 colab 池: %q", agg.Detail)
	}
	// 期望池只剩 colab 且缺失：聚合未观测、不借历史 kaggle.json 的
	// 新鲜度伪造年龄。
	if agg.Observed || agg.AgeS != nil {
		t.Fatalf("缺 colab 时聚合应未观测且无年龄: %+v", agg)
	}
	if strings.Contains(agg.Detail, "missing=colab,kaggle") {
		t.Fatalf("聚合明细不得再列 kaggle 为期望池: %q", agg.Detail)
	}

	colabEnv := envelopeBySource(t, snap.DataSources, "provider_status.colab")
	if colabEnv.Status == DataSourceStatusOK || colabEnv.Observed {
		t.Fatalf("缺 colab 时 provider_status.colab 条目标应标记缺失而非 ok/observed: %+v", colabEnv)
	}
	if colabEnv.Status != DataSourceStatusNoData || !colabEnv.Expected {
		t.Fatalf("provider_status.colab 应为 expected+no_data: %+v", colabEnv)
	}
	if colabEnv.AgeS != nil || colabEnv.UpdatedAt != 0 {
		t.Fatalf("缺源条目不伪造年龄/时间戳: %+v", colabEnv)
	}
	if colabEnv.Scope == "" {
		t.Fatalf("缺源条目仍须带口径: %+v", colabEnv)
	}
	if !strings.Contains(colabEnv.Detail, "colab.json") {
		t.Fatalf("缺源明细应指明 colab.json: %q", colabEnv.Detail)
	}

	// 历史 kaggle.json 在源也不出信封、不出池。
	requireNoEnvelope(t, snap.DataSources, "provider_status.kaggle")
	requireNoOverviewPool(t, snap.Overview, OverviewPoolKaggle)
}

func TestProviderStatusEnvelopeAllPoolsPresentOK(t *testing.T) {
	c, _ := providerStatusEnvelopeFixture(t, true, true)
	snap := c.Refresh(context.Background())
	if snap.Overview == nil {
		t.Fatal("Refresh 必须带 overview")
	}

	agg := envelopeBySource(t, snap.DataSources, "provider_status")
	if agg.Status != DataSourceStatusOK || !agg.Observed || agg.AgeS == nil {
		t.Fatalf("齐池时 provider_status 聚合应 ok、observed 且带年龄: %+v", agg)
	}
	if strings.Contains(agg.Detail, "missing=") {
		t.Fatalf("齐池聚合不应标缺池: %q", agg.Detail)
	}
	// 期望池只剩 colab：colab 条目/池 ok，历史 kaggle 文件不出信封/池。
	for _, pool := range []string{OverviewPoolColab} {
		env := envelopeBySource(t, snap.DataSources, "provider_status."+pool)
		if env.Status != DataSourceStatusOK || !env.Observed || env.AgeS == nil {
			t.Fatalf("齐池时 %s 条目应 ok 且带年龄: %+v", pool, env)
		}
		p := overviewPoolByName(t, snap.Overview, pool)
		if p.DataSourceMissing || p.SessionsStatus != DataSourceStatusOK {
			t.Fatalf("齐池时概览 %s 不应标缺源: %+v", pool, p)
		}
	}
	requireNoEnvelope(t, snap.DataSources, "provider_status.kaggle")
	requireNoOverviewPool(t, snap.Overview, OverviewPoolKaggle)
}
