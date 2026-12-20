package bridgedb

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestSupplyWatermarkTelemetryAndDiskAlerts(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	pol := DefaultSupplyPolicy()
	pol.TelemetryMinSpanMS = 60_000
	pol.TelemetryBytesPerDay = 2 << 20
	pol.DFFreeMinBytes = 5 << 30
	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	in := SupplyWatermarkInput{
		TelemetryObserved: true, DFObserved: true, Policy: pol,
	}

	in.ObservedAtMS = base
	in.TelemetryBytes = 1 << 20
	in.DFFreeBytes = 10 << 30
	if tr, err := st.RecordSupplyWatermark(ctx, in); err != nil || len(tr) != 0 {
		t.Fatalf("initial sample: transitions=%v err=%v", tr, err)
	}

	in.ObservedAtMS = base + 10*60*1000
	in.TelemetryBytes = 10 << 20
	in.DFFreeBytes = 1 << 30
	tr, err := st.RecordSupplyWatermark(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if !hasSupplyTransition(tr, SupplyRuleTelemetry, "telemetry", SupplyAlertOpen) {
		t.Fatalf("telemetry growth did not open: %v", tr)
	}
	if !hasSupplyTransition(tr, SupplyRuleDiskFree, "disk", SupplyAlertOpen) {
		t.Fatalf("low disk did not open: %v", tr)
	}

	in.ObservedAtMS = base + 20*60*1000
	in.DFFreeBytes = 10 << 30
	tr, err = st.RecordSupplyWatermark(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if !hasSupplyTransition(tr, SupplyRuleDiskFree, "disk", SupplyAlertClosed) {
		t.Fatalf("disk recovery did not close: %v", tr)
	}

	sum, err := st.SupplySummary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Pools) < 3 {
		t.Fatalf("summary pools=%v, want at least colab/kaggle/resident", sum.Pools)
	}
	if !hasOpenSupplyAlert(sum, "telemetry_growth:telemetry") {
		t.Fatalf("summary open alerts=%v, want telemetry alert", sum.OpenAlerts)
	}
}

func hasSupplyTransition(trs []SupplyAlertTransition, rule, object, state string) bool {
	for _, tr := range trs {
		if tr.Rule == rule && tr.Object == object && tr.State == state {
			return true
		}
	}
	return false
}

func hasOpenSupplyAlert(sum SupplySummary, dedupe string) bool {
	for _, a := range sum.OpenAlerts {
		if a.DedupeKey == dedupe {
			return true
		}
	}
	return false
}
