package dash

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func testThreePoolCollector(now *time.Time, collect func() (*ThreePoolState, error)) *Collector {
	c := &Collector{
		threePoolNow:     func() time.Time { return *now },
		threePoolCollect: collect,
	}
	return c
}

func sampleThreePoolState() *ThreePoolState {
	minutes := 12.5
	busy := true
	return &ThreePoolState{
		Sources: []SupplySource{{Key: "colab", Name: "Colab", State: "observed"}},
		Metrics: []RuntimeMetric{{Source: "colab", EffectiveMinutes: &minutes}},
		Leases:  []LeaseDetail{{Source: "colab", Backend: "colab-a", Busy: &busy}},
		Gate:    FloorGate{Known: true, Text: "已观测"},
	}
}

func TestCachedThreePoolDeepCopyIsolation(t *testing.T) {
	now := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)
	c := testThreePoolCollector(&now, func() (*ThreePoolState, error) {
		return sampleThreePoolState(), nil
	})

	first := c.cachedThreePool()
	*first.Metrics[0].EffectiveMinutes = 99
	*first.Leases[0].Busy = false
	first.Sources[0].Name = "changed"
	first.Leases = append(first.Leases, LeaseDetail{Backend: "caller-only"})

	second := c.cachedThreePool()
	if got := *second.Metrics[0].EffectiveMinutes; got != 12.5 {
		t.Fatalf("metric pointer mutation leaked into cache: %v", got)
	}
	if got := *second.Leases[0].Busy; !got {
		t.Fatal("lease pointer mutation leaked into cache")
	}
	if second.Sources[0].Name != "Colab" || len(second.Leases) != 1 {
		t.Fatalf("slice mutation leaked into cache: %+v", second)
	}
}

func TestCachedThreePoolRefreshesAfterTTL(t *testing.T) {
	now := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)
	var calls atomic.Int32
	c := testThreePoolCollector(&now, func() (*ThreePoolState, error) {
		calls.Add(1)
		state := sampleThreePoolState()
		state.Sources[0].Name = "Colab #" + string(rune('0'+calls.Load()))
		return state, nil
	})

	if got := c.cachedThreePool().Sources[0].Name; got != "Colab #1" {
		t.Fatalf("first collection = %q", got)
	}
	now = now.Add(threePoolCacheTTL - time.Nanosecond)
	if got := c.cachedThreePool().Sources[0].Name; got != "Colab #1" {
		t.Fatalf("cache refreshed before TTL: %q", got)
	}
	now = now.Add(time.Nanosecond)
	if got := c.cachedThreePool().Sources[0].Name; got != "Colab #2" {
		t.Fatalf("cache did not refresh at TTL: %q", got)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("collector calls = %d, want 2", got)
	}
}

func TestCachedThreePoolFallsBackToStaleOnFailureAndPanic(t *testing.T) {
	now := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)
	var fail atomic.Bool
	c := testThreePoolCollector(&now, func() (*ThreePoolState, error) {
		if fail.Load() {
			return nil, errors.New("lease file unavailable")
		}
		return sampleThreePoolState(), nil
	})
	first := c.cachedThreePool()
	if first.Stale {
		t.Fatal("initial snapshot marked stale")
	}
	fail.Store(true)
	now = now.Add(threePoolCacheTTL)
	stale := c.cachedThreePool()
	if !stale.Stale || stale.Error == "" {
		t.Fatalf("failed refresh did not mark stale: %+v", stale)
	}
	if stale.Sources[0].Name != "Colab" {
		t.Fatalf("failed refresh discarded old snapshot: %+v", stale)
	}

	c.threePoolCollect = func() (*ThreePoolState, error) { panic("collector blew up") }
	now = now.Add(threePoolCacheTTL)
	stale = c.cachedThreePool()
	if !stale.Stale || stale.Error == "" {
		t.Fatalf("panic refresh did not fall back stale: %+v", stale)
	}
}

func TestCollectThreePoolWiresLeaseRuntimeMetrics(t *testing.T) {
	dir := t.TempDir()
	policy := filepath.Join(dir, "sched.json")
	lease := filepath.Join(dir, "colab.json")
	params := filepath.Join(dir, "lease-params.json")
	for path, body := range map[string]string{
		policy: `{"floor":{"include_leased_pools":false}}`,
		lease:  `{"updated":1700000000,"leases":[{"backend":"colab-a","account":"a","status":"active","expires_at":4102444800}]}`,
		params: `{"leases":[{"provider":"colab","account":"a","backend":"colab-a","effective_minutes_24h":42.5,"completion_rate_24h":0.75,"effective_start_p95_s_24h":12,"interruption_loss_min_24h":3.5,"rul_median_s":600}]}`,
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	state := collectThreePool(Config{
		ColabLeasePath: lease, LeaseParamsPath: params,
		KaggleLeasePath:       filepath.Join(dir, "missing-kaggle.json"),
		ModelScopeCNLeasePath: filepath.Join(dir, "missing-ms-cn.json"),
	}, policy, nil)
	if len(state.Metrics) == 0 {
		t.Fatal("missing metric rows")
	}
	m := state.Metrics[0]
	if m.EffectiveMinutes == nil || *m.EffectiveMinutes != 42.5 || m.CompletionRate == nil || *m.CompletionRate != 0.75 || m.EffectiveStartP95 == nil || *m.EffectiveStartP95 != 12 || m.InterruptionLoss == nil || *m.InterruptionLoss != 3.5 {
		t.Fatalf("runtime metrics not wired: %+v", m)
	}
	if state.Gate.IncludeLeasedPools || state.Gate.CurrentFloorCount != 1 {
		t.Fatalf("reserved pools changed floor semantics: %+v", state.Gate)
	}
}

func TestCollectThreePoolGatePolicyStatus(t *testing.T) {
	dir := t.TempDir()
	tests := []struct {
		name        string
		path        string
		body        string
		wantKnown   bool
		wantInclude bool
		wantText    string
	}{
		{name: "missing", path: filepath.Join(dir, "missing.json"), wantText: "启用门状态未知"},
		{name: "explicit false", path: filepath.Join(dir, "false.json"), body: `{"floor":{"include_leased_pools":false}}`, wantKnown: true, wantText: "启用门未翻牌"},
		{name: "explicit true", path: filepath.Join(dir, "true.json"), body: `{"floor":{"include_leased_pools":true}}`, wantKnown: true, wantInclude: true, wantText: "启用门已翻牌"},
		{name: "corrupt", path: filepath.Join(dir, "corrupt.json"), body: `{`, wantText: "启用门状态未知"},
		{name: "unreadable", path: dir, wantText: "启用门状态未知"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.body != "" {
				if err := os.WriteFile(tt.path, []byte(tt.body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			state := collectThreePool(Config{}, tt.path, nil)
			if state.Gate.Known != tt.wantKnown || state.Gate.IncludeLeasedPools != tt.wantInclude {
				t.Fatalf("gate = %+v, want known=%v include=%v", state.Gate, tt.wantKnown, tt.wantInclude)
			}
			if !strings.Contains(state.Gate.Text, tt.wantText) {
				t.Fatalf("gate text = %q, want %q", state.Gate.Text, tt.wantText)
			}
		})
	}
}

func TestThreePoolPageContainsSegmentBLabels(t *testing.T) {
	for _, want := range []string{
		"S5 启用门已开启", "S5 启用门未开启", "启用门状态未知",
		"未启用储备池，当前 floor 仅计 Colab", "有效状态", "暂无数据",
	} {
		if !strings.Contains(Page, want) {
			t.Fatalf("Page missing %q", want)
		}
	}
}

func TestCachedThreePoolConcurrentReads(t *testing.T) {
	now := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)
	var calls atomic.Int32
	c := testThreePoolCollector(&now, func() (*ThreePoolState, error) {
		calls.Add(1)
		return sampleThreePoolState(), nil
	})

	const readers = 32
	var wg sync.WaitGroup
	wg.Add(readers)
	for i := 0; i < readers; i++ {
		go func() {
			defer wg.Done()
			state := c.cachedThreePool()
			state.Sources[0].Name = "caller mutation"
		}()
	}
	wg.Wait()
	if got := calls.Load(); got != 1 {
		t.Fatalf("concurrent readers triggered %d collections, want 1", got)
	}
	if got := c.cachedThreePool().Sources[0].Name; got != "Colab" {
		t.Fatalf("concurrent caller mutation leaked: %q", got)
	}
}
