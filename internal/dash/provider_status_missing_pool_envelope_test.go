package dash

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestProviderStatusEnvelopeMissingColabPoolExplicitNoData 复现现网缺陷：
// provider-status/ 只有 kaggle.json、缺 colab.json 时，聚合信封仍为 ok，
// 且没有 provider_status.colab 条目。缺池必须显式 no_data，聚合不得 ok，
// 已有 kaggle 条目保持真实观测/新鲜度不变。
func TestProviderStatusEnvelopeMissingColabPoolExplicitNoData(t *testing.T) {
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	now := time.Now().Unix()
	leasePath := filepath.Join(dir, "colab-lease.json")
	writeFile(t, leasePath, fmt.Sprintf(`{"version":1,"leases":[
		{"backend":"colab-a","account":"cozy","id":"l-a","status":"active","role":"active","expires_at":%d}]}`,
		now+3600))
	statusDir := filepath.Join(dir, "provider-status")
	writeProviderStatus(t, statusDir, "kaggle.json", fmt.Sprintf(
		`{"provider":"kaggle","kind":"leased","updated_at":%d,"backends":[`+
			`{"name":"kaggle-a","state":"healthy","health_ok":true,`+
			`"sessions":{"active":2,"max":4}}],"events":[]}`, now-60))

	cfg := Config{
		History:           5,
		SchedPolicyPath:   policy,
		LeasesPath:        leases,
		ColabLeasePath:    leasePath,
		ProviderStatusDir: statusDir,
	}
	isolateColabStatePaths(t, &cfg)
	c := New(loadRouter(t, ""), cfg)
	snap := c.Refresh(context.Background())
	if snap.Overview == nil {
		t.Fatal("Refresh 必须带 overview")
	}

	// 概览池仍应显式缺源。
	colab := overviewPoolByName(t, snap.Overview, OverviewPoolColab)
	if !colab.DataSourceMissing || colab.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("缺 colab.json 时概览池必须显式 missing/no_data: %+v", colab)
	}

	// 缺池时聚合不得报 ok，必须是 no_data 并指出缺池。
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
	if agg.AgeS == nil {
		t.Fatalf("部分观测时聚合仍应带已观测源的新鲜度: %+v", agg)
	}

	// 缺失池必须有显式 no_data 明细条目，不伪造年龄/时间戳/观测。
	colabEnv := envelopeBySource(t, snap.DataSources, "provider_status.colab")
	if colabEnv.Status == DataSourceStatusOK || colabEnv.Observed {
		t.Fatalf("缺 colab 条目不应为 ok/observed: %+v", colabEnv)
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

	// 已有池条目保持不变。
	kaggleEnv := envelopeBySource(t, snap.DataSources, "provider_status.kaggle")
	if kaggleEnv.Status != DataSourceStatusOK || !kaggleEnv.Observed || kaggleEnv.AgeS == nil {
		t.Fatalf("已有 kaggle 条目应保持 ok/observed/age: %+v", kaggleEnv)
	}
	if age := *kaggleEnv.AgeS; age < 58 || age > 70 {
		t.Fatalf("已有 kaggle 年龄异常: %d", age)
	}
}

// TestProviderStatusEnvelopeAllPoolsPresentOK 回归保护：colab/kaggle 齐全时
// 聚合与两条已有池条目都为 ok 且带年龄，不出现 missing 标记。
func TestProviderStatusEnvelopeAllPoolsPresentOK(t *testing.T) {
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	now := time.Now().Unix()
	statusDir := filepath.Join(dir, "provider-status")
	writeProviderStatus(t, statusDir, "colab.json", fmt.Sprintf(
		`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[`+
			`{"name":"colab-a","state":"healthy","health_ok":true,`+
			`"sessions":{"active":2,"max":4}}],"events":[]}`, now-120))
	writeProviderStatus(t, statusDir, "kaggle.json", fmt.Sprintf(
		`{"provider":"kaggle","kind":"leased","updated_at":%d,"backends":[`+
			`{"name":"kaggle-a","state":"healthy","health_ok":true,`+
			`"sessions":{"active":2,"max":4}}],"events":[]}`, now-60))
	cfg := Config{
		History:           5,
		SchedPolicyPath:   policy,
		LeasesPath:        leases,
		ProviderStatusDir: statusDir,
	}
	isolateColabStatePaths(t, &cfg)
	c := New(loadRouter(t, ""), cfg)
	snap := c.Refresh(context.Background())

	agg := envelopeBySource(t, snap.DataSources, "provider_status")
	if agg.Status != DataSourceStatusOK || !agg.Observed || agg.AgeS == nil {
		t.Fatalf("齐池时聚合应 ok/observed/age: %+v", agg)
	}
	if strings.Contains(agg.Detail, "missing=") {
		t.Fatalf("齐池聚合不应标缺池: %q", agg.Detail)
	}
	for _, pool := range []string{OverviewPoolColab, OverviewPoolKaggle} {
		envs := 0
		for _, env := range snap.DataSources {
			if env.Source == "provider_status."+pool {
				envs++
			}
		}
		if envs != 1 {
			t.Fatalf("齐池时 %s 应有且仅有一条条目: %d", pool, envs)
		}
		env := envelopeBySource(t, snap.DataSources, "provider_status."+pool)
		if env.Status != DataSourceStatusOK || !env.Observed || env.AgeS == nil {
			t.Fatalf("齐池时 %s 条目应 ok/observed/age: %+v", pool, env)
		}
	}
}
