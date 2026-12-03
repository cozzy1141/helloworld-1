package dash

import (
	"errors"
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
