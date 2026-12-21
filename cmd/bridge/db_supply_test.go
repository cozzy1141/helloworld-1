package main

import (
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func TestSupplyStaleDetail(t *testing.T) {
	now := time.Unix(1800000000, 0).UnixMilli()
	fresh := bridgedb.SupplySummary{Pools: []bridgedb.SupplyPoolSummary{
		{Pool: "colab", ObservedAtMS: now - 60_000},
		{Pool: "kaggle", ObservedAtMS: now - 2*60_000},
	}}
	if got := supplyStaleDetail(fresh, now, 0); got != "" {
		t.Fatalf("max-age=0 is display only, got %q", got)
	}
	if got := supplyStaleDetail(fresh, now, 5*time.Minute); got != "" {
		t.Fatalf("fresh supply reported stale: %q", got)
	}
	if got := supplyStaleDetail(fresh, now, time.Minute); !strings.Contains(got, "kaggle") {
		t.Fatalf("old pool must be named: %q", got)
	}
	if got := supplyStaleDetail(bridgedb.SupplySummary{}, now, time.Minute); got == "" {
		t.Fatal("no rows must be stale, not a fresh zero")
	}
	missing := bridgedb.SupplySummary{Pools: []bridgedb.SupplyPoolSummary{{Pool: "resident"}}}
	if got := supplyStaleDetail(missing, now, time.Minute); !strings.Contains(got, "resident") {
		t.Fatalf("missing observation must be named: %q", got)
	}
}
