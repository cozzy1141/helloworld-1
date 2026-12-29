package dash

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Kaggle is removed and Colab ensure is off (cold standby): their UNKNOWN
// must stay visible but must not block applied. Local stays strict, and a
// Colab diff still blocks.
func TestDBReadEvidencePoolCaliber(t *testing.T) {
	now := time.Now().UnixMilli()
	mk := func(colab, kaggle, local string) *DBReadShadowReport {
		return &DBReadShadowReport{
			Status: DBReadShadowStatusUnknown, LegacySource: DBReadShadowLegacySource,
			GeneratedAtMS: now, Freshness: DBReadShadowFreshness{Status: "ok"},
			Pools: []DBReadShadowPool{
				{Pool: OverviewPoolColab, Status: colab, Metrics: map[string]DBReadShadowMetric{
					"components_total": {Status: colab, Detail: "ensure off"}}},
				{Pool: OverviewPoolKaggle, Status: kaggle, Metrics: map[string]DBReadShadowMetric{
					"components_online": {Status: kaggle, Detail: "removed"}}},
				{Pool: OverviewPoolLocal, Status: local},
			},
		}
	}
	dir := t.TempDir()
	ledger := filepath.Join(dir, "ledger.jsonl")
	f, err := os.Create(ledger)
	if err != nil { t.Fatal(err) }
	for i := 40; i >= 1; i-- {
		row := DBReadShadowLedgerRow{TS: now - int64(i)*int64(time.Minute/time.Millisecond),
			ReadOnly: true, Status: DBReadShadowStatusUnknown, Freshness: "ok",
			LegacySource: DBReadShadowLegacySource,
			Pools: map[string]string{OverviewPoolColab: DBReadShadowStatusUnknown,
				OverviewPoolKaggle: DBReadShadowStatusUnknown, OverviewPoolLocal: DBReadShadowStatusMatch},
			Residuals: []DBReadShadowResidual{
				{Name: "colab/components_total", Pool: "colab", Metric: "components_total", Status: DBReadShadowStatusUnknown, Detail: "ensure off"},
				{Name: "kaggle/components_online", Pool: "kaggle", Metric: "components_online", Status: DBReadShadowStatusUnknown, Detail: "removed"}}}
		b, _ := json.Marshal(row)
		f.Write(append(b, '\n'))
	}
	f.Close()

	if ok, why := DBReadCutoverEvidence(mk(DBReadShadowStatusUnknown, DBReadShadowStatusUnknown, DBReadShadowStatusMatch), ledger); !ok {
		t.Fatalf("UNKNOWN colab/kaggle blocked evidence: %s", why)
	}
	if ok, _ := DBReadCutoverEvidence(mk(DBReadShadowStatusUnknown, DBReadShadowStatusUnknown, DBReadShadowStatusUnknown), ledger); ok {
		t.Fatal("local UNKNOWN must block")
	}
	if ok, _ := DBReadCutoverEvidence(mk(DBReadShadowStatusDiff, DBReadShadowStatusUnknown, DBReadShadowStatusMatch), ledger); ok {
		t.Fatal("colab diff must block")
	}
}
