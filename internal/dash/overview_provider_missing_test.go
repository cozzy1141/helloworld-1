package dash

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// kaggle-removal batch2 口径：overview 期望池只剩 colab（+local/device
// 三池）。历史 kaggle 卡/provider-status 文件兼容读不崩，但不产生
// kaggle 池、不标 missing/stale、不进聚合；CheckKaggleProviderSource
// 旧字段恒忽略（夹具仍置 true 证明不复活）。

// providerStatusFixture 构造一池 provider-status：ageSec<0 表示文件缺失，
// 否则 updated_at = now-ageSec（与池内一条带会话画像的 backend）。
func providerStatusFixture(pool string, now int64, ageSec int64, active int64, max int) ProviderStatus {
	if ageSec < 0 {
		return ProviderStatus{}
	}
	name := pool + "-a"
	if pool == OverviewPoolColab {
		name = "colab-a"
	}
	return ProviderStatus{
		Provider:  pool,
		Kind:      "leased",
		UpdatedAt: now - ageSec,
		Path:      filepath.Join("/state/provider-status", pool+".json"),
		Backends: []ProviderBackendStatus{
			{Name: name, State: "healthy", HealthOK: true,
				Sessions: ProviderSessions{Active: active, Max: max}},
		},
	}
}

func providersFixture(now, colabAge, kaggleAge int64) []ProviderStatus {
	var out []ProviderStatus
	if colabAge >= 0 {
		out = append(out, providerStatusFixture(OverviewPoolColab, now, colabAge, 2, 4))
	}
	if kaggleAge >= 0 {
		out = append(out, providerStatusFixture(OverviewPoolKaggle, now, kaggleAge, 2, 4))
	}
	return out
}

func overviewBothChecked(now int64, providers []ProviderStatus, reg *SessionRegistry) overviewSources {
	return overviewSources{
		Providers:                 providers,
		CheckColabProviderSource:  true,
		CheckKaggleProviderSource: true, // 已废弃：恒忽略，不得复活 kaggle 池
		Registry:                  reg,
		Now:                       now,
	}
}

// requireNoOverviewPool 断言 overview 三池里没有指定池（kaggle 已移除）。
func requireNoOverviewPool(t *testing.T, ov *OverviewSummary, pool string) {
	t.Helper()
	if ov == nil {
		t.Fatal("overview nil")
	}
	for _, p := range ov.Pools {
		if p.Pool == pool {
			t.Fatalf("overview 不得有 %s 池: %+v", pool, ov.Pools)
		}
	}
	if len(ov.Pools) != 3 {
		t.Fatalf("overview pools=%d want 3 (colab/local/device): %+v", len(ov.Pools), ov.Pools)
	}
}

// TestOverviewBothProviderSourcesMissing：colab.json 与历史 kaggle.json
// 都不存在时只有 colab 显式标 missing，kaggle 不出池、不标缺源。
func TestOverviewBothProviderSourcesMissing(t *testing.T) {
	now := int64(1_800_000_000)
	cards := []Backend{
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: true, MaxSessions: 2},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, nil, nil))
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	p := overviewPoolByName(t, ov, OverviewPoolColab)
	if p.Sessions != 0 || !p.DataSourceMissing || !p.Incomplete ||
		p.SessionsStatus != DataSourceStatusNoData || p.SessionsError == "" {
		t.Fatalf("colab 缺源必须显式 no_data: %+v", p)
	}
	if !strings.Contains(p.IncompleteNote, "数据源缺失") ||
		!strings.Contains(p.IncompleteNote, "data source missing") ||
		!strings.Contains(p.IncompleteNote, "provider-status/colab.json") {
		t.Fatalf("colab 缺源原因应中英可读且指明文件: %q", p.IncompleteNote)
	}
	if p.SessionsAgeS != nil {
		t.Fatalf("缺源池不得伪造年龄: %+v", p)
	}
	if ov.Total != 0 {
		t.Fatalf("历史 kaggle 卡不得进总计: %+v", ov)
	}
	if !ov.DataSourceMissing || len(ov.DataSourceMissingPools) != 1 ||
		ov.DataSourceMissingPools[0] != OverviewPoolColab {
		t.Fatalf("总览缺源池应只有 colab: %+v", ov)
	}
	if ov.SessionsStatus != DataSourceStatusNoData || !strings.Contains(ov.SessionsError, "colab.json") {
		t.Fatalf("总览应显式 no_data 并指出缺源池: %+v", ov)
	}
	for _, pool := range []string{OverviewPoolLocal, OverviewPoolDevice} {
		if overviewPoolByName(t, ov, pool).DataSourceMissing {
			t.Fatalf("非 leased 池不应被标缺源: %+v", ov.Pools)
		}
	}
	raw, err := json.Marshal(ov)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"data_source_missing_pools":["colab"]`) {
		t.Fatalf("overview JSON 应带缺源池对账字段: %s", raw)
	}
	if strings.Contains(string(raw), "kaggle") {
		t.Fatalf("overview JSON 不得残留 kaggle: %s", raw)
	}
}

// TestOverviewKaggleProviderSourceMissingOnly：只有历史 kaggle 源缺失、
// colab 在源时，什么都不标 missing（kaggle 已移除，不是期望池）。
func TestOverviewKaggleProviderSourceMissingOnly(t *testing.T) {
	now := int64(1_800_000_000)
	cards := []Backend{
		{Name: "colab-a", Kind: "colab", URL: "http://127.0.0.1:19005", OK: true, Sessions: 2, MaxSessions: 4},
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: true, MaxSessions: 2},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, providersFixture(now, 10, -1), nil))
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if colab.DataSourceMissing || colab.SessionsAgeS == nil || *colab.SessionsAgeS != 10 {
		t.Fatalf("有 colab.json 的池不应标缺源且应带 age: %+v", colab)
	}
	if ov.DataSourceMissing || len(ov.DataSourceMissingPools) != 0 {
		t.Fatalf("kaggle 缺源不得标总览缺源: %+v", ov)
	}
	if ov.Total != 1 || ov.Sessions != 2 {
		t.Fatalf("历史 kaggle 卡不得进聚合: %+v", ov)
	}
}

// TestOverviewColabProviderSourceMissingOnly：colab 缺、历史 kaggle 在
// 也救不回 colab 缺源，且不产生 kaggle 池。
func TestOverviewColabProviderSourceMissingOnly(t *testing.T) {
	now := int64(1_800_000_000)
	cards := []Backend{
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: true, Sessions: 2, MaxSessions: 4},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, providersFixture(now, -1, 10), nil))
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if !colab.DataSourceMissing || colab.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("colab 缺源必须显式标记: %+v", colab)
	}
	if len(ov.DataSourceMissingPools) != 1 || ov.DataSourceMissingPools[0] != OverviewPoolColab {
		t.Fatalf("总览缺源池应只有 colab: %+v", ov)
	}
	if ov.Total != 0 || ov.Sessions != 0 {
		t.Fatalf("历史 kaggle 卡/源不得进聚合: %+v", ov)
	}
}

// TestOverviewKaggleProviderStatusStale：历史 kaggle.json 过期不标
// stale、不进总览；新鲜 colab 保持 ok。
func TestOverviewKaggleProviderStatusStale(t *testing.T) {
	now := int64(1_800_000_000)
	cards := []Backend{
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: true, Sessions: 2, MaxSessions: 4},
		{Name: "colab-a", Kind: "colab", URL: "http://127.0.0.1:19005", OK: true, Sessions: 1, MaxSessions: 4},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, providersFixture(now, 10, 3600), nil))
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if colab.DataSourceStale || colab.SessionsStatus != DataSourceStatusOK {
		t.Fatalf("新鲜 colab 不应被历史 kaggle 过期误标 stale: %+v", colab)
	}
	if ov.DataSourceStale || len(ov.DataSourceStalePools) != 0 {
		t.Fatalf("历史 kaggle 过期不得进总览 stale: %+v", ov)
	}
	if ov.SessionsStatus != DataSourceStatusOK || ov.Sessions != 1 {
		t.Fatalf("总览应 ok 且只计 colab 会话: %+v", ov)
	}
	raw, err := json.Marshal(ov)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "kaggle") {
		t.Fatalf("overview JSON 不得残留 kaggle: %s", raw)
	}
}

// TestOverviewColabProviderStatusStale 覆盖 colab 过期：文件在但
// updated_at 超过新鲜窗口，数值保留为最后已知值并显式标 stale；
// 新鲜的历史 kaggle 源不掩盖、不出池。
func TestOverviewColabProviderStatusStale(t *testing.T) {
	now := int64(1_800_000_000)
	cards := []Backend{
		{Name: "colab-a", Kind: "colab", URL: "http://127.0.0.1:19005", OK: true, Sessions: 3, MaxSessions: 4},
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: true, Sessions: 1, MaxSessions: 4},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, providersFixture(now, 3600, 10), nil))
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if !colab.DataSourceStale || colab.DataSourceMissing || !colab.Incomplete ||
		colab.SessionsStatus != DataSourceStatusStale ||
		colab.SessionsAgeS == nil || *colab.SessionsAgeS != 3600 {
		t.Fatalf("colab 过期必须显式标 stale 并带 age: %+v", colab)
	}
	if colab.Sessions != 3 {
		t.Fatalf("过期池应保留最后已知会话数供对账: %+v", colab)
	}
	if !strings.Contains(colab.IncompleteNote, "数据源过期") ||
		!strings.Contains(colab.IncompleteNote, "data source stale") ||
		!strings.Contains(colab.IncompleteNote, "colab.json") {
		t.Fatalf("过期原因应中英可读且指明文件: %q", colab.IncompleteNote)
	}
	if !ov.DataSourceStale || len(ov.DataSourceStalePools) != 1 || ov.DataSourceStalePools[0] != OverviewPoolColab {
		t.Fatalf("总览过期池应只有 colab: %+v", ov)
	}
	if ov.SessionsStatus != DataSourceStatusStale || ov.SessionsError == "" {
		t.Fatalf("总览应显式 stale: %+v", ov)
	}
	raw, err := json.Marshal(ov)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"data_source_stale":true`, `"data_source_stale_pools":["colab"]`, `"sessions_status":"stale"`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("overview JSON 缺 %s: %s", want, raw)
		}
	}
}

// TestOverviewKaggleAgeAndLiveReconcile：registry 里历史 kaggle 实活
// 不进 overview；colab age/实活对账字段可用，概览 Sessions 与实活相等。
func TestOverviewKaggleAgeAndLiveReconcile(t *testing.T) {
	now := int64(1_800_000_000)
	reg := &SessionRegistry{Known: true, LiveByPool: map[string]int64{
		OverviewPoolColab: 1, OverviewPoolKaggle: 3,
	}}
	cards := []Backend{
		{Name: "kaggle-a", RuntimeKind: "kaggle", URL: "http://127.0.0.1:19018", OK: true, Sessions: 9, MaxSessions: 4},
		{Name: "colab-a", Kind: "colab", URL: "http://127.0.0.1:19005", OK: true, Sessions: 7, MaxSessions: 4},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, providersFixture(now, 30, 120), reg))
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if colab.Sessions != 1 || colab.LiveSessions == nil || *colab.LiveSessions != 1 ||
		colab.SessionsAgeS == nil || *colab.SessionsAgeS != 30 {
		t.Fatalf("colab 对账/age 不对: %+v", colab)
	}
	if colab.DataSourceStale || colab.DataSourceMissing || colab.SessionsStatus != DataSourceStatusOK {
		t.Fatalf("新鲜 colab 不应标 missing/stale: %+v", colab)
	}
	if ov.Sessions != 1 || ov.SessionsStatus != DataSourceStatusOK {
		t.Fatalf("总览实活合计应为 1（历史 kaggle 3 不计）且状态 ok: %+v", ov)
	}
	raw, err := json.Marshal(ov)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"live_sessions":1`) {
		t.Fatalf("分池对账字段 live_sessions 应进 JSON: %s", raw)
	}
	if strings.Contains(string(raw), "kaggle") {
		t.Fatalf("overview JSON 不得残留 kaggle: %s", raw)
	}
}

// TestRefreshBothProviderSourcesMissing 端到端：provider-status 目录为空时，
// Refresh/Snapshot 的概览只有 colab 显式标缺源（期望池只剩 colab）。
func TestRefreshBothProviderSourcesMissing(t *testing.T) {
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	leasePath := filepath.Join(dir, "colab-lease.json")
	writeFile(t, leasePath, fmt.Sprintf(`{"version":1,"leases":[
		{"backend":"colab-a","account":"cozy","id":"l-a","status":"active","role":"active","expires_at":%d}]}`,
		time.Now().Unix()+3600))
	statusDir := filepath.Join(dir, "provider-status")
	// 目录（尚）不存在、colab.json 不存在：colab 缺源，kaggle 不出池。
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
	ov := snap.Overview
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	p := overviewPoolByName(t, ov, OverviewPoolColab)
	if !p.DataSourceMissing || p.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("Refresh 缺源时 colab 应显式标 missing: %+v", p)
	}
	if len(ov.DataSourceMissingPools) != 1 || ov.DataSourceMissingPools[0] != OverviewPoolColab {
		t.Fatalf("总览缺源池应只有 colab: %+v", ov)
	}
	if ov.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("总览应显式 no_data: %+v", ov)
	}
	requireNoEnvelope(t, snap.DataSources, "provider_status.kaggle")
}

// TestRefreshKaggleProviderStatusStale 端到端：历史 kaggle.json 的
// updated_at 过期也不标 stale、不出信封；新鲜 colab 不受影响。
func TestRefreshKaggleProviderStatusStale(t *testing.T) {
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	now := time.Now().Unix()
	leasePath := filepath.Join(dir, "colab-lease.json")
	writeFile(t, leasePath, fmt.Sprintf(`{"version":1,"leases":[
		{"backend":"colab-a","account":"cozy","id":"l-a","status":"active","role":"active","expires_at":%d}]}`,
		now+3600))
	statusDir := filepath.Join(dir, "provider-status")
	writeProviderStatus(t, statusDir, "colab.json", fmt.Sprintf(
		`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[],"events":[]}`, now))
	writeProviderStatus(t, statusDir, "kaggle.json", fmt.Sprintf(
		`{"provider":"kaggle","kind":"leased","updated_at":%d,"backends":[`+
			`{"name":"kaggle-a","state":"healthy","health_ok":true,"sessions":{"active":2,"max":4}}],"events":[]}`,
		now-3600))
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
	ov := snap.Overview
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if colab.DataSourceStale || colab.DataSourceMissing {
		t.Fatalf("新鲜空 colab.json 不应误标: %+v", colab)
	}
	if ov.DataSourceStale || len(ov.DataSourceStalePools) != 0 {
		t.Fatalf("历史 kaggle 过期不得进总览 stale: %+v", ov)
	}
	requireNoEnvelope(t, snap.DataSources, "provider_status.kaggle")
}

// Fresh provider-status files do not make a zero session count trustworthy
// when the live session registry is unavailable and no card can report
// slots. Only colab is an expected pool now; a fresh historical kaggle
// file changes nothing and gets no pool.
func TestOverviewFreshProviderWithoutRegistryIsNoData(t *testing.T) {
	now := int64(1_800_000_000)
	ov := aggregateOverviewWith(nil, overviewBothChecked(now, providersFixture(now, 10, 10), nil))
	checkOverviewSums(t, ov)
	requireNoOverviewPool(t, ov, OverviewPoolKaggle)
	p := overviewPoolByName(t, ov, OverviewPoolColab)
	if p.Sessions != 0 || p.SessionsStatus != DataSourceStatusNoData || !p.Incomplete {
		t.Fatalf("colab 无 registry/卡片时必须是 no_data: %+v", p)
	}
	if p.SessionsError == "" || p.SessionsAgeS != nil {
		t.Fatalf("colab no_data 应带原因且无伪造年龄: %+v", p)
	}
	if ov.SessionsStatus != DataSourceStatusNoData || ov.SessionsError == "" || !ov.Incomplete {
		t.Fatalf("总览应为 no_data: %+v", ov)
	}
}
