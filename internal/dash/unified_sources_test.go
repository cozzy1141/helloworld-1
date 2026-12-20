package dash

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/sessionlog"
)

func TestUnifiedDashSourcesObservedAndMissingNoData(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	st, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, Role: "test"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.SyncDashComponents(ctx, []bridgedb.DashComponent{{
		Name: "leased-a", Kind: "leased", URL: "http://127.0.0.1:9001", Priority: 3,
		SessionEnabled: true, State: "active", UpdatedAt: 100, MetadataJSON: `{"provider":"colab"}`,
	}}, 1000); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SyncDashLeases(ctx, []bridgedb.DashLease{{
		LeaseID: "lease-1", Kind: "leased", Source: "bridge", Backend: "leased-a",
		State: "active", UpdatedAt: 100, MetadataJSON: `{"agent":"a"}`,
	}}, 1000); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SyncDashSessions(ctx, []bridgedb.DashSession{{
		SessionID: "sess-1", Backend: "leased-a", State: "active",
		StartedAt: 100, HeartbeatAt: 200,
	}}, 1000); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SyncDashEvents(ctx, []bridgedb.EventInput{{
		OccurredAt: 100000, Kind: "session.start", SessionID: "sess-1", Backend: "leased-a",
		PayloadJSON: `{"id":"sess-1","kind":"start","ts":100,"id":"sess-1"}`,
	}}, 1000); err != nil {
		t.Fatal(err)
	}
	if _, err := st.RecordDashLaneQueueObservation(ctx, 1000); err != nil {
		t.Fatal(err)
	}
	st.Close()

	t.Setenv(bridgedb.ReadEnv, "components,leases,sessions,events,lane_queue")
	cfg := Config{
		History: 5, BridgeDBPath: dbPath, LegacySQLiteReads: true,
		SessionEventsPath: filepath.Join(dir, "missing-events.jsonl"),
		TasksPath:         filepath.Join(dir, "missing-tasks.json"),
		QueuePath:         filepath.Join(dir, "missing-queue.json"),
	}
	isolateColabStatePaths(t, &cfg)
	snap := New(loadRouter(t, ""), cfg).Refresh(ctx)
	if len(snap.Backends) != 1 || snap.Backends[0].Name != "leased-a" {
		t.Fatalf("unified components not used: %+v", snap.Backends)
	}
	leasesStatus := ""
	if snap.Sched != nil {
		leasesStatus = snap.Sched.LeasesStatus
	}
	if leasesStatus != DataSourceStatusOK {
		t.Fatalf("unified leases status=%q sched=%+v", leasesStatus, snap.Sched)
	}
	statusBySource := map[string]string{}
	obsBySource := map[string]bool{}
	for _, e := range snap.DataSources {
		statusBySource[e.Source] = e.Status
		obsBySource[e.Source] = e.Observed
	}
	for _, src := range []string{"components", "leases", "sessions", "events", "lane_queue"} {
		if statusBySource[src] != DataSourceStatusOK || !obsBySource[src] {
			t.Errorf("source %s = %q observed=%v", src, statusBySource[src], obsBySource[src])
		}
	}

	// Missing DB => enabled domains are no_data, never synthetic zero/ok.
	missingCfg := cfg
	missingCfg.BridgeDBPath = filepath.Join(dir, "missing.db")
	if _, err := os.Stat(missingCfg.BridgeDBPath); !os.IsNotExist(err) {
		t.Fatal("expected missing db")
	}
	snap2 := New(loadRouter(t, ""), missingCfg).Refresh(ctx)
	if len(snap2.Backends) != 0 {
		t.Fatalf("missing db should not fall back to legacy cards: %+v", snap2.Backends)
	}
	for _, e := range snap2.DataSources {
		switch e.Source {
		case "components", "leases", "sessions", "events", "lane_queue":
			if e.Status != DataSourceStatusNoData || e.Observed {
				t.Errorf("missing db source %s status=%q observed=%v", e.Source, e.Status, e.Observed)
			}
		}
	}
}

func TestUnifiedDashSourcesNeverObservedIsNoData(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	initialized := filepath.Join(dir, "initialized.db")
	st, err := bridgedb.Open(ctx, bridgedb.Options{Path: initialized, Role: "test"})
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	empty := filepath.Join(dir, "empty.db")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	t.Setenv(bridgedb.ReadEnv, "components,leases,sessions,events")
	for _, dbPath := range []string{initialized, empty} {
		cfg := Config{
			History: 5, BridgeDBPath: dbPath, LegacySQLiteReads: true,
			SessionEventsPath: filepath.Join(dir, "missing-events.jsonl"),
			TasksPath:         filepath.Join(dir, "missing-tasks.json"),
			QueuePath:         filepath.Join(dir, "missing-queue.json"),
		}
		isolateColabStatePaths(t, &cfg)
		snap := New(loadRouter(t, ""), cfg).Refresh(ctx)
		if len(snap.Backends) != 0 {
			t.Fatalf("%s: never-observed components must not synthesize cards: %+v", dbPath, snap.Backends)
		}
		for _, e := range snap.DataSources {
			switch e.Source {
			case "components", "backends_probe", "leases", "sessions", "events", "session_registry":
				if e.Status != DataSourceStatusNoData || e.Observed {
					t.Errorf("%s: source %s status=%q observed=%v err=%v", dbPath, e.Source, e.Status, e.Observed, e.Error)
				}
			}
		}
		if snap.Sched != nil && snap.Sched.LeasesStatus != DataSourceStatusNoData {
			t.Errorf("%s: leases status=%q want no_data", dbPath, snap.Sched.LeasesStatus)
		}
	}
}

func TestUnifiedSessionEventKindKeepsCanonicalCase(t *testing.T) {
	rows := []bridgedb.Event{
		{Kind: "session.start", SessionID: "s1", PayloadJSON: `{"id":"s1","kind":"start","ts":10}`},
		{Kind: "session.end", SessionID: "s1", PayloadJSON: `{"id":"s1","kind":"end","ts":20}`},
	}
	events := make([]sessionlog.Event, 0, len(rows))
	for _, row := range rows {
		ev, ok := sessionEventFromRow(row)
		if !ok {
			t.Fatalf("row %q not accepted", row.Kind)
		}
		events = append(events, ev)
	}
	if events[1].Kind != sessionlog.KindEnd {
		t.Fatalf("kind=%q want %q", events[1].Kind, sessionlog.KindEnd)
	}
	reg := buildSessionRegistry(events, time.Unix(30, 0), nil)
	if reg.Live != 0 {
		t.Fatalf("ended session counted live: %+v", reg)
	}
}

func TestSetDomainWatermarkShowsActualRowsOnMismatch(t *testing.T) {
	var d unifiedDomainObs
	// 共享表还有原生写入方：读侧实际 3 行，而采集水位仍记录快照时的 2 行。
	setDomainWatermark(&d, bridgedb.SourceObservation{
		Source: "components", Revision: 2, ObservedAtMS: 1000, RowCount: 2,
	}, 3)
	if !d.observed || d.updatedAt != 1 || d.revision != 2 {
		t.Fatalf("watermark not applied: %+v", d)
	}
	if d.detail != "rows=3 obs_rows=2" {
		t.Fatalf("detail=%q want rows=3 obs_rows=2", d.detail)
	}
	// 一致时保持原来的单一 rows= 口径。
	var same unifiedDomainObs
	setDomainWatermark(&same, bridgedb.SourceObservation{
		Source: "components", Revision: 1, ObservedAtMS: 2000, RowCount: 3,
	}, 3)
	if same.detail != "rows=3" {
		t.Fatalf("detail=%q want rows=3", same.detail)
	}
}
