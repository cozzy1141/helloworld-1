package dash

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// §2.1 生产回读 2026-12-25: colab components_total legacy9/db10 diff 且
// detail 为空，RESIDUAL_ALLOW 点名要求 detail 非空，无从点名。db 多出的
// 行（provider 动态行/未 prune 旧行）必须归因进 detail。
func TestDBReadShadowTotalDiffCarriesDetail(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	nowMS := time.Now().UnixMilli()
	writeDBReadShadowFixture(t, dbPath, nowMS, true)
	legacy := shadowTestLegacyOverview()
	legacy.Pools[0].Total = 0 // colab legacy 0 vs db 1
	rep := buildDBReadShadowReport(context.Background(), dbPath, legacy, nowMS, nil, nil)
	for _, p := range rep.Pools {
		if p.Pool != OverviewPoolColab {
			continue
		}
		m := p.Metrics["components_total"]
		if m.Status != DBReadShadowStatusDiff {
			t.Fatalf("components_total status=%s want diff: %+v", m.Status, m)
		}
		if !strings.Contains(m.Detail, "db-only") {
			t.Fatalf("components_total diff detail must attribute db-only rows, got %q", m.Detail)
		}
		return
	}
	t.Fatal("colab pool missing")
}
