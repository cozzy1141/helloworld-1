package dash

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func writeDBReadShadowFixture(t *testing.T, dbPath string, nowMS int64, withData bool) {
	t.Helper()
	ctx := context.Background()
	st, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, Source: bridgedb.SourceBridge, Role: "dash", NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	snap := bridgedb.DashSnapshot{
		ObservedAtMS:      nowMS - 10_000,
		ComponentsPresent: true,
		LeasesPresent:     true,
		SessionsPresent:   true,
		EventsPresent:     true,
		Components:        []bridgedb.DashComponent{},
		Leases:            []bridgedb.DashLease{},
		Sessions:          []bridgedb.DashSession{},
		Events:            []bridgedb.EventInput{},
	}
	if withData {
		snap.Components = []bridgedb.DashComponent{
			{Name: "colab-1", Kind: "leased", URL: "http://colab-1", Priority: 1, SessionEnabled: true, ExecEnabled: true, MaxSessions: 4, State: "active", UpdatedAt: nowMS - 10_000, MetadataJSON: `{"provider":"colab"}`},
			{Name: "kaggle-1", Kind: "leased", URL: "http://kaggle-1", Priority: 1, SessionEnabled: true, ExecEnabled: true, MaxSessions: 4, State: "active", UpdatedAt: nowMS - 10_000, MetadataJSON: `{"provider":"kaggle"}`},
			{Name: "local-1", Kind: "local", URL: "http://local-1", Priority: 1, SessionEnabled: true, ExecEnabled: true, MaxSessions: 4, State: "active", UpdatedAt: nowMS - 10_000, MetadataJSON: `{}`},
			{Name: "local-2", Kind: "local", URL: "http://local-2", Priority: 1, SessionEnabled: true, ExecEnabled: true, MaxSessions: 4, State: "active", UpdatedAt: nowMS - 10_000, MetadataJSON: `{}`},
		}
		snap.Sessions = []bridgedb.DashSession{
			{SessionID: "s-colab-active", Backend: "colab-1", State: "active", StartedAt: nowMS - 30_000, HeartbeatAt: nowMS - 10_000, MetadataJSON: `{}`},
			{SessionID: "s-local-active", Backend: "local-1", State: "active", StartedAt: nowMS - 30_000, HeartbeatAt: nowMS - 10_000, MetadataJSON: `{}`},
			{SessionID: "s-colab-ended", Backend: "colab-1", State: "ended", StartedAt: nowMS - 30_000, HeartbeatAt: nowMS - 10_000, MetadataJSON: `{}`},
		}
	}
	if _, err := st.SyncDashSnapshot(ctx, snap); err != nil {
		t.Fatal(err)
	}
}

func shadowTestLegacyOverview() *OverviewSummary {
	liveColab := int64(1)
	liveKaggle := int64(0)
	liveLocal := int64(1)
	return &OverviewSummary{
		Online: 3, Offline: 1, Total: 4, Sessions: 3,
		Pools: []OverviewPool{
			{Pool: OverviewPoolColab, Label: "Colab", Online: 1, Offline: 0, Total: 1, Sessions: 2, LiveSessions: &liveColab},
			{Pool: OverviewPoolKaggle, Label: "Kaggle", Online: 1, Offline: 0, Total: 1, Sessions: 0, LiveSessions: &liveKaggle},
			{Pool: OverviewPoolLocal, Label: "Local", Online: 1, Offline: 1, Total: 2, Sessions: 1, LiveSessions: &liveLocal},
		},
	}
}

func TestDBReadShadowDiffFixtureAppliedFalse(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	nowMS := time.Now().UnixMilli()
	writeDBReadShadowFixture(t, dbPath, nowMS, true)

	rep := buildDBReadShadowReport(context.Background(), dbPath, shadowTestLegacyOverview(), nowMS, nil, nil)
	if rep.Applied {
		t.Fatal("shadow must never apply traffic cutover")
	}
	if !rep.ReadOnly {
		t.Fatal("shadow DB read must be read-only")
	}
	if rep.Status != DBReadShadowStatusUnknown {
		t.Fatalf("status=%s want UNKNOWN (no health facts in fixture)", rep.Status)
	}
	if rep.ReviewDate != DBReadShadowReviewDate || rep.LegacyRetireDate != DBReadShadowLegacyRetireDate ||
		rep.ObservationStart != DBReadShadowObservationStart || rep.MinObservationDays != DBReadShadowMinObservationDays {
		t.Fatalf("shadow exit contract missing: %+v", rep)
	}
	byPool := map[string]DBReadShadowPool{}
	for _, p := range rep.Pools {
		byPool[p.Pool] = p
	}
	colab := byPool[OverviewPoolColab]
	if colab.Status != DBReadShadowStatusUnknown {
		t.Fatalf("colab status=%s want UNKNOWN", colab.Status)
	}
	if colab.Metrics["sessions"].Legacy == nil || *colab.Metrics["sessions"].Legacy != 2 ||
		colab.Metrics["sessions"].DB == nil || *colab.Metrics["sessions"].DB != 1 ||
		colab.Metrics["sessions"].Status != DBReadShadowStatusUnknown {
		t.Fatalf("colab sessions non-live口径 should be UNKNOWN: %+v", colab.Metrics["sessions"])
	}
	if colab.Metrics["live_sessions"].Status != DBReadShadowStatusMatch {
		t.Fatalf("colab live_sessions should match: %+v", colab.Metrics["live_sessions"])
	}
	if colab.Metrics["components_total"].Status != DBReadShadowStatusMatch {
		t.Fatalf("colab components_total should match: %+v", colab.Metrics["components_total"])
	}
	kaggle := byPool[OverviewPoolKaggle]
	// Fixture rows carry no health fact: online is UNKNOWN, never a
	// fabricated match/diff from state=active.
	if kaggle.Status != DBReadShadowStatusUnknown ||
		kaggle.Metrics["components_online"].Status != DBReadShadowStatusUnknown {
		t.Fatalf("kaggle without health fact should be UNKNOWN: %+v", kaggle)
	}
	local := byPool[OverviewPoolLocal]
	if local.Metrics["components_online"].Status != DBReadShadowStatusUnknown {
		t.Fatalf("local online without health fact should be UNKNOWN: %+v", local.Metrics["components_online"])
	}
	if colab.Freshness.Status != "ok" {
		t.Fatalf("freshness status=%s want ok: %+v", colab.Freshness.Status, colab.Freshness)
	}
	if colab.Freshness.MaxAgeS == nil || *colab.Freshness.MaxAgeS > 60 {
		t.Fatalf("freshness age wrong: %+v", colab.Freshness)
	}
	raw, err := json.Marshal(rep)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["applied"] != false {
		t.Fatalf("json applied=%v want false", decoded["applied"])
	}
}

func TestDBReadShadowMissingDBIsUnknownNotZero(t *testing.T) {
	nowMS := time.Now().UnixMilli()
	rep := buildDBReadShadowReport(context.Background(), filepath.Join(t.TempDir(), "missing.db"), shadowTestLegacyOverview(), nowMS, nil, nil)
	if rep.Applied {
		t.Fatal("applied must stay false")
	}
	if rep.Status != DBReadShadowStatusUnknown {
		t.Fatalf("status=%s want UNKNOWN", rep.Status)
	}
	for _, p := range rep.Pools {
		if p.Status != DBReadShadowStatusUnknown {
			t.Fatalf("pool %s status=%s want UNKNOWN", p.Pool, p.Status)
		}
		for name, m := range p.Metrics {
			if m.Status != DBReadShadowStatusUnknown || m.DB != nil {
				t.Fatalf("pool %s metric %s must be UNKNOWN with nil db, not 0: %+v", p.Pool, name, m)
			}
		}
		if p.Freshness.Status != DBReadShadowStatusUnknown {
			t.Fatalf("pool %s freshness=%s want UNKNOWN", p.Pool, p.Freshness.Status)
		}
	}
}

func TestDBReadShadowObservedEmptyMatchesZero(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "empty.db")
	nowMS := time.Now().UnixMilli()
	writeDBReadShadowFixture(t, dbPath, nowMS, false)
	zero := int64(0)
	legacy := &OverviewSummary{Pools: []OverviewPool{
		{Pool: OverviewPoolColab, Online: 0, Total: 0, Sessions: 0, LiveSessions: &zero},
		{Pool: OverviewPoolKaggle, Online: 0, Total: 0, Sessions: 0, LiveSessions: &zero},
		{Pool: OverviewPoolLocal, Online: 0, Total: 0, Sessions: 0, LiveSessions: &zero},
	}}
	rep := buildDBReadShadowReport(context.Background(), dbPath, legacy, nowMS, nil, nil)
	if rep.Status != DBReadShadowStatusMatch {
		t.Fatalf("observed-empty should match zero: %+v", rep)
	}
	for _, p := range rep.Pools {
		m := p.Metrics["sessions"]
		if m.Status != DBReadShadowStatusMatch || m.DB == nil || *m.DB != 0 {
			t.Fatalf("pool %s observed empty sessions should be real 0: %+v", p.Pool, m)
		}
	}
}

func TestDBReadShadowColdEmptyDBUnobservedIsUnknown(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "cold.db")
	st, err := bridgedb.Open(context.Background(), bridgedb.Options{Path: dbPath, Role: "dash", NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	st.Close()
	nowMS := time.Now().UnixMilli()
	rep := buildDBReadShadowReport(context.Background(), dbPath, shadowTestLegacyOverview(), nowMS, nil, nil)
	if rep.Status != DBReadShadowStatusUnknown {
		t.Fatalf("cold empty DB status=%s want UNKNOWN", rep.Status)
	}
	for _, p := range rep.Pools {
		if p.Status != DBReadShadowStatusUnknown {
			t.Fatalf("pool %s status=%s want UNKNOWN", p.Pool, p.Status)
		}
	}
	for _, src := range rep.Freshness.Sources {
		if src.Status != DBReadShadowStatusUnknown {
			t.Fatalf("source %s status=%s want UNKNOWN on cold unobserved DB", src.Source, src.Status)
		}
	}
	if len(rep.ExitCriteria) == 0 || rep.ReviewDate != "2026-12-28" || rep.LegacyRetireDate != "2027-01-04" {
		t.Fatalf("exit contract missing: %+v", rep)
	}
}

func TestCollectorSnapshotExposesShadowAppliedFalse(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	nowMS := time.Now().UnixMilli()
	writeDBReadShadowFixture(t, dbPath, nowMS, true)
	cfg := Config{
		History: 5, BridgeDBPath: dbPath,
		SessionEventsPath: filepath.Join(dir, "missing-events.jsonl"),
		TasksPath:         filepath.Join(dir, "missing-tasks.json"),
		QueuePath:         filepath.Join(dir, "missing-queue.json"),
	}
	isolateColabStatePaths(t, &cfg)
	col := New(loadRouter(t, ""), cfg)
	snap := col.Refresh(context.Background())
	if snap.DBReadShadow == nil {
		t.Fatal("snapshot missing db_read_shadow")
	}
	if snap.DBReadShadow.Applied {
		t.Fatal("collector shadow must be applied=false")
	}
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		DBReadShadow struct {
			Applied          bool   `json:"applied"`
			Status           string `json:"status"`
			LegacyRetireDate string `json:"legacy_retire_date"`
		} `json:"db_read_shadow"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded.DBReadShadow.Applied || decoded.DBReadShadow.Status == "" ||
		decoded.DBReadShadow.LegacyRetireDate != "2027-01-04" {
		t.Fatalf("api json shadow wrong: %+v", decoded.DBReadShadow)
	}
}

func TestDBReadShadowProviderOverlayDoesNotMaskMissingDBHealth(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	nowMS := time.Now().UnixMilli()
	writeDBReadShadowFixture(t, dbPath, nowMS, true)

	legacy := shadowTestLegacyOverview()
	for i := range legacy.Pools {
		switch legacy.Pools[i].Pool {
		case OverviewPoolColab, OverviewPoolKaggle:
			legacy.Pools[i].Online, legacy.Pools[i].Offline = 0, 1
		}
	}
	providers := []ProviderStatus{
		{Provider: "colab", Backends: []ProviderBackendStatus{{Name: "colab-1", State: "offline"}}},
		{Provider: "kaggle", Backends: []ProviderBackendStatus{{Name: "kaggle-1", State: "offline"}}},
	}
	rep := buildDBReadShadowReport(context.Background(), dbPath, legacy, nowMS, providers, nil)
	byPool := map[string]DBReadShadowPool{}
	for _, p := range rep.Pools {
		byPool[p.Pool] = p
	}
	// E1: DB side stands alone. Live provider files must not mask a DB
	// without health facts, or shadow can never prove the collector works.
	for _, pool := range []string{OverviewPoolColab, OverviewPoolKaggle} {
		m := byPool[pool].Metrics["components_online"]
		if m.Status != DBReadShadowStatusUnknown {
			t.Fatalf("%s components_online without DB health fact should be UNKNOWN: %+v", pool, m)
		}
	}
}

func TestDBReadShadowAttributesUnverifiedOnline(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	nowMS := time.Now().UnixMilli()
	writeDBReadShadowFixture(t, dbPath, nowMS, true)

	// Fixture DB rows have no health fact at all: every pool's online is
	// UNKNOWN with attribution, regardless of live provider files.
	legacy := shadowTestLegacyOverview()
	for i := range legacy.Pools {
		switch legacy.Pools[i].Pool {
		case OverviewPoolColab:
			legacy.Pools[i].Online, legacy.Pools[i].Offline = 1, 0
		case OverviewPoolKaggle:
			legacy.Pools[i].Online, legacy.Pools[i].Offline = 0, 1
		}
	}
	providers := []ProviderStatus{
		{Provider: "colab", Backends: []ProviderBackendStatus{{Name: "colab-1", State: "active", HealthOK: true}}},
	}
	rep := buildDBReadShadowReport(context.Background(), dbPath, legacy, nowMS, providers, nil)
	byPool := map[string]DBReadShadowPool{}
	for _, p := range rep.Pools {
		byPool[p.Pool] = p
	}
	if m := byPool[OverviewPoolColab].Metrics["components_online"]; m.Status != DBReadShadowStatusUnknown {
		t.Fatalf("colab components_online without DB health should be UNKNOWN: %+v", m)
	}
	kg := byPool[OverviewPoolKaggle].Metrics["components_online"]
	if kg.Status != DBReadShadowStatusUnknown || kg.Legacy == nil || *kg.Legacy != 0 {
		t.Fatalf("kaggle components_online should be UNKNOWN, not fabricated diff: %+v", kg)
	}
	if !strings.Contains(kg.Detail, "health unknown=1") {
		t.Fatalf("kaggle residual must be attributed to missing DB health: %q", kg.Detail)
	}
}
