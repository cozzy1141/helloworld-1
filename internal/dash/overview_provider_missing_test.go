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

// providerStatusFixture 构造 colab 池 provider-status：ageSec<0 表示文件
// 缺失，否则 updated_at = now-ageSec（与池内一条带会话画像的 backend）。
// 已移除源不再有池/信封（fix2），本文件只验 colab 期望池口径。
func providerStatusFixture(pool string, now int64, ageSec int64, active int64, max int) ProviderStatus {
	if ageSec < 0 {
		return ProviderStatus{}
	}
	return ProviderStatus{
		Provider:  pool,
		Kind:      "leased",
		UpdatedAt: now - ageSec,
		Path:      filepath.Join("/state/provider-status", pool+".json"),
		Backends: []ProviderBackendStatus{
			{Name: pool + "-a", State: "healthy", HealthOK: true,
				Sessions: ProviderSessions{Active: active, Max: max}},
		},
	}
}

func providersFixture(now, colabAge int64) []ProviderStatus {
	var out []ProviderStatus
	if colabAge >= 0 {
		out = append(out, providerStatusFixture(OverviewPoolColab, now, colabAge, 2, 4))
	}
	return out
}

func overviewBothChecked(now int64, providers []ProviderStatus, reg *SessionRegistry) overviewSources {
	return overviewSources{
		Providers:                providers,
		CheckColabProviderSource: true,
		Registry:                 reg,
		Now:                      now,
	}
}

func assertNoRemovedPool(t *testing.T, ov *OverviewSummary) {
	t.Helper()
	for _, p := range ov.Pools {
		if isRemovedProviderKey(p.Pool) {
			t.Fatalf("已移除池不得出现: %+v", ov.Pools)
		}
	}
	raw, _ := json.Marshal(ov)
	if strings.Contains(strings.ToLower(string(raw)), removedProviderKey) {
		t.Fatalf("overview JSON 含已移除源字样: %s", raw)
	}
}

// colab.json 不存在时 colab 池显式标 missing，而不是静默记 0。
func TestOverviewBothProviderSourcesMissing(t *testing.T) {
	now := int64(1_800_000_000)
	ov := aggregateOverviewWith(nil, overviewBothChecked(now, nil, nil))
	checkOverviewSums(t, ov)
	assertNoRemovedPool(t, ov)
	p := overviewPoolByName(t, ov, OverviewPoolColab)
	if p.Sessions != 0 || !p.DataSourceMissing || !p.Incomplete ||
		p.SessionsStatus != DataSourceStatusNoData || p.SessionsError == "" {
		t.Fatalf("colab 缺失必须显式 no_data: %+v", p)
	}
	if !strings.Contains(p.IncompleteNote, "数据源缺失") ||
		!strings.Contains(p.IncompleteNote, "data source missing") ||
		!strings.Contains(p.IncompleteNote, "provider-status/colab.json") {
		t.Fatalf("缺源原因应中英可读且指明文件: %q", p.IncompleteNote)
	}
	if p.SessionsAgeS != nil {
		t.Fatalf("缺源池不得伪造年龄: %+v", p)
	}
	if !ov.DataSourceMissing || len(ov.DataSourceMissingPools) != 1 ||
		ov.DataSourceMissingPools[0] != OverviewPoolColab {
		t.Fatalf("总览应暴露缺失池: %+v", ov)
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
		t.Fatalf("overview JSON 应带缺失池对账字段: %s", raw)
	}
}

// colab 在源时带 age 且不标缺源。
func TestOverviewColabProviderSourceMissingOnly(t *testing.T) {
	now := int64(1_800_000_000)
	cards := []Backend{
		{Name: "colab-a", Kind: "colab", URL: "http://127.0.0.1:19005", OK: true, Sessions: 2, MaxSessions: 4},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, providersFixture(now, 10), nil))
	checkOverviewSums(t, ov)
	assertNoRemovedPool(t, ov)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if colab.DataSourceMissing || colab.SessionsAgeS == nil || *colab.SessionsAgeS != 10 {
		t.Fatalf("有 colab.json 的池不应标缺源且应带 age: %+v", colab)
	}
	if len(ov.DataSourceMissingPools) != 0 {
		t.Fatalf("总览不应有缺源池: %+v", ov)
	}
}

// colab 过期：文件在但 updated_at 超过新鲜窗口，数值保留为最后已知值
// 并显式标 stale。
func TestOverviewColabProviderStatusStale(t *testing.T) {
	now := int64(1_800_000_000)
	cards := []Backend{
		{Name: "colab-a", Kind: "colab", URL: "http://127.0.0.1:19005", OK: true, Sessions: 2, MaxSessions: 4},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, providersFixture(now, 3600), nil))
	checkOverviewSums(t, ov)
	assertNoRemovedPool(t, ov)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if !colab.DataSourceStale || colab.DataSourceMissing || !colab.Incomplete ||
		colab.SessionsStatus != DataSourceStatusStale {
		t.Fatalf("colab 过期必须显式标 stale: %+v", colab)
	}
	if colab.Sessions != 2 {
		t.Fatalf("过期池应保留最后已知会话数供对账: %+v", colab)
	}
	if colab.SessionsAgeS == nil || *colab.SessionsAgeS != 3600 {
		t.Fatalf("colab 过期池应带真实 age: %+v", colab)
	}
	if !strings.Contains(colab.IncompleteNote, "数据源过期") ||
		!strings.Contains(colab.IncompleteNote, "data source stale") ||
		!strings.Contains(colab.IncompleteNote, "colab.json") {
		t.Fatalf("过期原因应中英可读且指明文件: %q", colab.IncompleteNote)
	}
	if !ov.DataSourceStale || len(ov.DataSourceStalePools) != 1 || ov.DataSourceStalePools[0] != OverviewPoolColab {
		t.Fatalf("总览应暴露过期池: %+v", ov)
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

// age 与分池实活对账：registry Known 时 LiveSessions 即该池实活数，
// 概览 Sessions 与之相等、与卡片上报口径不再混淆。
func TestOverviewColabAgeAndLiveReconcile(t *testing.T) {
	now := int64(1_800_000_000)
	reg := &SessionRegistry{Known: true, LiveByPool: map[string]int64{
		OverviewPoolColab: 3,
	}}
	cards := []Backend{
		{Name: "colab-a", Kind: "colab", URL: "http://127.0.0.1:19005", OK: true, Sessions: 9, MaxSessions: 4},
	}
	ov := aggregateOverviewWith(cards, overviewBothChecked(now, providersFixture(now, 120), reg))
	checkOverviewSums(t, ov)
	assertNoRemovedPool(t, ov)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if colab.Sessions != 3 || colab.LiveSessions == nil || *colab.LiveSessions != 3 {
		t.Fatalf("colab 概览会话应与实活对账一致（3）: %+v", colab)
	}
	if colab.SessionsAgeS == nil || *colab.SessionsAgeS != 120 {
		t.Fatalf("colab age 应由 colab.json updated_at 计算为 120: %+v", colab)
	}
	if colab.DataSourceStale || colab.DataSourceMissing || colab.SessionsStatus != DataSourceStatusOK {
		t.Fatalf("新鲜 colab 不应标 missing/stale: %+v", colab)
	}
	if ov.Sessions != 3 || ov.SessionsStatus != DataSourceStatusOK {
		t.Fatalf("总览实活合计应为 3 且状态 ok: %+v", ov)
	}
	raw, err := json.Marshal(ov)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"live_sessions":3`) {
		t.Fatalf("分池对账字段 live_sessions 应进 JSON: %s", raw)
	}
}

// Refresh 端到端：provider-status 目录为空时概览 colab 显式标缺源。
func TestRefreshBothProviderSourcesMissing(t *testing.T) {
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	leasePath := filepath.Join(dir, "colab-lease.json")
	writeFile(t, leasePath, fmt.Sprintf(`{"version":1,"leases":[
		{"backend":"colab-a","account":"cozy","id":"l-a","status":"active","role":"active","expires_at":%d}]}`,
		time.Now().Unix()+3600))
	statusDir := filepath.Join(dir, "provider-status")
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
	assertNoRemovedPool(t, ov)
	p := overviewPoolByName(t, ov, OverviewPoolColab)
	if !p.DataSourceMissing || p.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("Refresh 缺失时 colab 应显式标 missing: %+v", p)
	}
	if len(ov.DataSourceMissingPools) != 1 {
		t.Fatalf("总览应暴露缺失池: %+v", ov)
	}
	if ov.SessionsStatus != DataSourceStatusNoData {
		t.Fatalf("总览应显式 no_data: %+v", ov)
	}
}

// Refresh 端到端：colab.json 过期时概览标 stale 且带 age，会话保留
// 最后已知数；已移除源旧文件不产生池/卡。
func TestRefreshColabProviderStatusStale(t *testing.T) {
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	now := time.Now().Unix()
	leasePath := filepath.Join(dir, "colab-lease.json")
	writeFile(t, leasePath, fmt.Sprintf(`{"version":1,"leases":[
		{"backend":"colab-a","account":"cozy","id":"l-a","status":"active","role":"active","expires_at":%d}]}`,
		now+3600))
	statusDir := filepath.Join(dir, "provider-status")
	writeProviderStatus(t, statusDir, "colab.json", fmt.Sprintf(
		`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[`+
			`{"name":"colab-a","state":"healthy","health_ok":true,"sessions":{"active":2,"max":4}}],"events":[]}`,
		now-3600))
	writeProviderStatus(t, statusDir, removedProviderKey+".json", fmt.Sprintf(
		`{"provider":%q,"kind":"leased","updated_at":%d,"backends":[`+
			`{"name":"old-a","state":"healthy","health_ok":true,"sessions":{"active":2,"max":4}}],"events":[]}`,
		removedProviderKey, now))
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
	assertNoRemovedPool(t, ov)
	colab := overviewPoolByName(t, ov, OverviewPoolColab)
	if !colab.DataSourceStale || colab.SessionsStatus != DataSourceStatusStale {
		t.Fatalf("Refresh 路径 colab 过期应显式标 stale: %+v", colab)
	}
	if colab.SessionsAgeS == nil || *colab.SessionsAgeS < 3500 {
		t.Fatalf("colab stale 应带真实 age: %+v", colab)
	}
	if !ov.DataSourceStale || len(ov.DataSourceStalePools) != 1 || ov.DataSourceStalePools[0] != OverviewPoolColab {
		t.Fatalf("总览过期池应只有 colab: %+v", ov)
	}
	for _, b := range snap.Backends {
		if isRemovedProviderKey(b.Provider) || isRemovedProviderKey(b.RuntimeKind) {
			t.Fatalf("已移除源旧文件不得出卡: %+v", b)
		}
	}
}

// Fresh provider-status files do not make a zero session count trustworthy
// when the live session registry is unavailable and no card can report slots.
func TestOverviewFreshProviderWithoutRegistryIsNoData(t *testing.T) {
	now := int64(1_800_000_000)
	ov := aggregateOverviewWith(nil, overviewBothChecked(now, providersFixture(now, 10), nil))
	checkOverviewSums(t, ov)
	assertNoRemovedPool(t, ov)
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
