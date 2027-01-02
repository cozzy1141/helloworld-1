package dash

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// E1 fail-first: DB components without a health fact (legacy state=active
// rows) must make components_online UNKNOWN, not a diff against a fabricated
// online count. Legacy kaggle online=0, DB row state=active: old code
// reported diff legacy=0 db=1.
func TestDBReadShadowOnlineUnknownWithoutHealthFact(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	nowMS := time.Now().UnixMilli()
	writeDBReadShadowFixture(t, dbPath, nowMS, true)
	legacy := shadowTestLegacyOverview()
	for i := range legacy.Pools {
		if legacy.Pools[i].Pool == OverviewPoolColab {
			legacy.Pools[i].Online, legacy.Pools[i].Offline = 0, 1
		}
	}
	rep := buildDBReadShadowReport(context.Background(), dbPath, legacy, nowMS, nil, nil)
	found := false
	for _, p := range rep.Pools {
		if p.Pool != OverviewPoolColab {
			continue
		}
		found = true
		m := p.Metrics["components_online"]
		if m.Status != DBReadShadowStatusUnknown {
			t.Fatalf("colab components_online=%+v want UNKNOWN (no health fact in DB)", m)
		}
	}
	if !found {
		t.Fatalf("colab pool missing in shadow report: %+v", rep.Pools)
	}
}
