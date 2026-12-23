package bridgedb

import (
	"context"
	"fmt"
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

func TestSupplyRelayFreshnessFromImportedGroupUpdatedAt(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "bridge.db")
	st, err := Open(ctx, Options{Path: path, NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	meta := `{"port":18881,"enabled":true,"agents":1,"members":["colab-a"],"backends":["colab-a"]}`
	group := RelayGroup{Name: "18881", Listen: "127.0.0.1:18881", Enabled: true,
		ControlState: "active", UpdatedAt: base - 10*60*1000, MetadataJSON: meta}
	if err := st.SyncRelayGroups(ctx, []RelayGroup{group}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RecordSupplyWatermark(ctx, SupplyWatermarkInput{ObservedAtMS: base}); err != nil {
		t.Fatal(err)
	}
	sum, err := st.SupplySummary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if p := supplyPoolByName(sum, "colab"); p == nil || p.RelayObserved {
		t.Fatalf("stale imported relay group must not be relay_observed: %+v", p)
	}
	if len(sum.OpenAlerts) != 0 {
		t.Fatalf("stale relay must not open alerts: %+v", sum.OpenAlerts)
	}

	group.UpdatedAt = base
	if err := st.SyncRelayGroups(ctx, []RelayGroup{group}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RecordSupplyWatermark(ctx, SupplyWatermarkInput{ObservedAtMS: base + 1000}); err != nil {
		t.Fatal(err)
	}
	sum, err = st.SupplySummary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if p := supplyPoolByName(sum, "colab"); p == nil || !p.RelayObserved || p.RelayAgents != 1 {
		t.Fatalf("fresh imported relay group must be relay_observed with agents=1: %+v", p)
	}
	if !hasOpenSupplyAlert(sum, "pool_agents_low:colab") {
		t.Fatalf("fresh imported relay group should open colab low alert: %+v", sum.OpenAlerts)
	}
}

func TestSupplyRelayObservedIsPerPool(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	meta := `{"port":18881,"enabled":true,"agents":1,"members":["colab-a"],"backends":["colab-a"]}`
	group := RelayGroup{Name: "18881", Listen: "127.0.0.1:18881", Enabled: true,
		ControlState: "active", UpdatedAt: base, MetadataJSON: meta}
	if err := st.SyncRelayGroups(ctx, []RelayGroup{group}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RecordSupplyWatermark(ctx, SupplyWatermarkInput{ObservedAtMS: base + 1000}); err != nil {
		t.Fatal(err)
	}
	sum, err := st.SupplySummary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if p := supplyPoolByName(sum, SupplyPoolColab); p == nil || !p.RelayObserved || p.RelayAgents != 1 {
		t.Fatalf("colab is covered by relay and must be observed: %+v", p)
	}
	for _, pool := range []string{SupplyPoolKaggle, SupplyPoolResident} {
		p := supplyPoolByName(sum, pool)
		if p == nil {
			t.Fatalf("%s row missing: %+v", pool, sum.Pools)
		}
		if p.RelayObserved {
			t.Fatalf("%s was not covered by relay and must not publish relay_observed: %+v", pool, p)
		}
	}
}

func supplyPoolByName(sum SupplySummary, name string) *SupplyPoolSummary {
	for i := range sum.Pools {
		if sum.Pools[i].Pool == name {
			return &sum.Pools[i]
		}
	}
	return nil
}

// TestSupplyStaleGapOpensAlert reproduces the production symptom: the ledger
// stopped updating for hours, but no supply alert was opened. A sample round
// that arrives after a gap longer than SampleMaxGapMS must open a durable
// watermark_stale alert instead of silently resuming.
func TestSupplyStaleGapOpensAlert(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	pol := DefaultSupplyPolicy()
	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	in := SupplyWatermarkInput{ObservedAtMS: base, Policy: pol}
	if tr, err := st.RecordSupplyWatermark(ctx, in); err != nil || len(tr) != 0 {
		t.Fatalf("initial sample: transitions=%v err=%v", tr, err)
	}

	// 2h48m later: mirrors the keeper observation (04:33 -> 07:21) with no
	// samples in between.
	in.ObservedAtMS = base + (2*60+48)*60*1000
	tr, err := st.RecordSupplyWatermark(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if !hasSupplyTransition(tr, "watermark_stale", "supply", SupplyAlertOpen) {
		t.Fatalf("stale gap did not open watermark_stale alert: %v", tr)
	}
	sum, err := st.SupplySummary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !hasOpenSupplyAlert(sum, "watermark_stale:supply") {
		t.Fatalf("open alerts=%v, want watermark_stale:supply", sum.OpenAlerts)
	}

	// The next healthy round must not open a duplicate alert.
	in.ObservedAtMS += 60 * 1000
	tr, err = st.RecordSupplyWatermark(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if hasSupplyTransition(tr, "watermark_stale", "supply", SupplyAlertOpen) {
		t.Fatalf("duplicate open transition on healthy round: %v", tr)
	}
}

func TestSupplyStaleAlertHoldsThenCloses(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	pol := DefaultSupplyPolicy()
	pol.StaleHoldMS = 2 * 60 * 1000
	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	in := SupplyWatermarkInput{ObservedAtMS: base, Policy: pol}
	if _, err := st.RecordSupplyWatermark(ctx, in); err != nil {
		t.Fatal(err)
	}
	in.ObservedAtMS = base + 16*60*1000
	if tr, err := st.RecordSupplyWatermark(ctx, in); err != nil || !hasSupplyTransition(tr, SupplyRuleWatermarkStale, "supply", SupplyAlertOpen) {
		t.Fatalf("gap: transitions=%v err=%v", tr, err)
	}
	in.ObservedAtMS += 60 * 1000
	if tr, err := st.RecordSupplyWatermark(ctx, in); err != nil || len(tr) != 0 {
		t.Fatalf("held alert must not close or reopen: transitions=%v err=%v", tr, err)
	}
	in.ObservedAtMS += 2 * 60 * 1000
	if tr, err := st.RecordSupplyWatermark(ctx, in); err != nil || !hasSupplyTransition(tr, SupplyRuleWatermarkStale, "supply", SupplyAlertClosed) {
		t.Fatalf("hold expiry: transitions=%v err=%v", tr, err)
	}
}

func TestSupplyStaleAlertEscapeHatch(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	pol := DefaultSupplyPolicy()
	pol.StaleAlertDisabled = true
	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	in := SupplyWatermarkInput{ObservedAtMS: base, Policy: pol}
	if _, err := st.RecordSupplyWatermark(ctx, in); err != nil {
		t.Fatal(err)
	}
	in.ObservedAtMS = base + 16*60*1000
	tr, err := st.RecordSupplyWatermark(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	if len(tr) != 0 {
		t.Fatalf("escape hatch must suppress stale transitions: %v", tr)
	}
	sum, err := st.SupplySummary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if hasOpenSupplyAlert(sum, "watermark_stale:supply") {
		t.Fatalf("escape hatch must suppress stale alert: %v", sum.OpenAlerts)
	}
}

func TestSupplyRelayTotalUnknownWhenADefaultPoolIsUnobserved(t *testing.T) {
	partial := supplyWatermarkSample{Pools: map[string]supplyPoolSample{
		SupplyPoolColab:    {RelayAgents: 5, RelayObserved: true},
		SupplyPoolKaggle:   {RelayAgents: 3, RelayObserved: true},
		SupplyPoolResident: {RelayAgents: 0, RelayObserved: false},
	}}
	if total, known := partial.relayTotal(); known {
		t.Fatalf("partial relay observation produced total=%d as known; an unobserved default pool is UNKNOWN, not 0", total)
	}
	full := supplyWatermarkSample{Pools: map[string]supplyPoolSample{
		SupplyPoolColab:      {RelayAgents: 3, RelayObserved: true},
		SupplyPoolKaggle:     {RelayAgents: 3, RelayObserved: true},
		SupplyPoolResident:   {RelayAgents: 1, RelayObserved: true},
		SupplyPoolModelScope: {RelayAgents: 2, RelayObserved: true},
	}}
	if total, known := full.relayTotal(); !known || total != 9 {
		t.Fatalf("complete observation total=%d known=%t, want 9/true", total, known)
	}
}

func TestSupplyUnobservedPoolOpensAndClosesAlert(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	ports := map[string]string{SupplyPoolColab: "18881", SupplyPoolKaggle: "18882", SupplyPoolResident: "18883"}
	groups := func(at int64, pools ...string) []RelayGroup {
		out := make([]RelayGroup, 0, len(pools))
		for _, pool := range pools {
			name := pool + "-a"
			meta := fmt.Sprintf(`{"port":%s,"enabled":true,"agents":3,"members":["%s","%s-1","%s-2"],"backends":["%s"]}`,
				ports[pool], name, name, name, name)
			out = append(out, RelayGroup{Name: ports[pool], Listen: "127.0.0.1:" + ports[pool],
				Enabled: true, ControlState: "active", UpdatedAt: at, MetadataJSON: meta})
		}
		return out
	}

	// Cold start without prior relay evidence is UNKNOWN, not "pool is gone":
	// no unobserved alert may open for a pool that was never observed.
	if err := st.SyncRelayGroups(ctx, groups(base, SupplyPoolKaggle), true); err != nil {
		t.Fatal(err)
	}
	if tr, err := st.RecordSupplyWatermark(ctx, SupplyWatermarkInput{ObservedAtMS: base + 1000}); err != nil {
		t.Fatal(err)
	} else if hasSupplyTransition(tr, SupplyRulePoolUnobserved, SupplyPoolColab, SupplyAlertOpen) {
		t.Fatalf("never-observed pool must not open unobserved alert: %v", tr)
	}

	// Colab is observed, then its relay group disappears from the snapshot.
	if err := st.SyncRelayGroups(ctx, groups(base+2000, SupplyPoolColab, SupplyPoolKaggle, SupplyPoolResident), true); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RecordSupplyWatermark(ctx, SupplyWatermarkInput{ObservedAtMS: base + 2000}); err != nil {
		t.Fatal(err)
	}
	if err := st.SyncRelayGroups(ctx, groups(base+3000, SupplyPoolKaggle, SupplyPoolResident), true); err != nil {
		t.Fatal(err)
	}
	tr, err := st.RecordSupplyWatermark(ctx, SupplyWatermarkInput{ObservedAtMS: base + 3000})
	if err != nil {
		t.Fatal(err)
	}
	if !hasSupplyTransition(tr, SupplyRulePoolUnobserved, SupplyPoolColab, SupplyAlertOpen) {
		t.Fatalf("vanished colab relay group must open unobserved alert: %v", tr)
	}
	sum, err := st.SupplySummary(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !hasOpenSupplyAlert(sum, "pool_relay_unobserved:colab") {
		t.Fatalf("open alerts=%v, want pool_relay_unobserved:colab", sum.OpenAlerts)
	}
	if p := supplyPoolByName(sum, SupplyPoolColab); p == nil || p.RelayObserved {
		t.Fatalf("vanished pool must stay unobserved: %+v", p)
	}

	// Recovery closes the alert.
	if err := st.SyncRelayGroups(ctx, groups(base+4000, SupplyPoolColab, SupplyPoolKaggle, SupplyPoolResident), true); err != nil {
		t.Fatal(err)
	}
	tr, err = st.RecordSupplyWatermark(ctx, SupplyWatermarkInput{ObservedAtMS: base + 4000})
	if err != nil {
		t.Fatal(err)
	}
	if !hasSupplyTransition(tr, SupplyRulePoolUnobserved, SupplyPoolColab, SupplyAlertClosed) {
		t.Fatalf("recovered colab relay group must close unobserved alert: %v", tr)
	}
}

func TestSupplyTotalAlertDoesNotFireOnPartialRelayObservation(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, Options{Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	base := time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).UnixMilli()
	meta := `{"port":18881,"enabled":true,"agents":1,"members":["colab-a"],"backends":["colab-a"]}`
	group := RelayGroup{Name: "18881", Listen: "127.0.0.1:18881", Enabled: true,
		ControlState: "active", UpdatedAt: base, MetadataJSON: meta}
	if err := st.SyncRelayGroups(ctx, []RelayGroup{group}, true); err != nil {
		t.Fatal(err)
	}
	pol := DefaultSupplyPolicy()
	pol.TotalAgentsLow = 100
	pol.TotalAgentsForMS = 1
	for _, at := range []int64{base + 1000, base + 2000} {
		tr, err := st.RecordSupplyWatermark(ctx, SupplyWatermarkInput{ObservedAtMS: at, Policy: pol})
		if err != nil {
			t.Fatal(err)
		}
		if hasSupplyTransition(tr, SupplyRuleTotalAgentsLow, "total", SupplyAlertOpen) {
			t.Fatalf("total alert fired from a partial observation (kaggle/resident unobserved): %v", tr)
		}
	}
}
