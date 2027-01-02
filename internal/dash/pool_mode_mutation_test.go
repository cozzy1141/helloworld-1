package dash

// Mutation-strengthening tests for pool_mode.go (slow-lane gremlins gate).
// Then unchanged: these only add assertions for the frozen S1-S8 scenarios.

import (
	"strings"
	"testing"
)

func TestPoolModesParseMutation(t *testing.T) {
	for _, s := range []string{"off", "OFF", " none ", "None"} {
		m := ParsePoolModes(s)
		// 回滚口只剩 kaggle 恒停用一条：其余全 active，kaggle 不复活。
		if m == nil || len(m) != 1 || m[OverviewPoolKaggle] != SourceModeDisabled {
			t.Fatalf("ParsePoolModes(%q)=%v want only kaggle disabled", s, m)
		}
		if m.Mode(OverviewPoolKaggle) != SourceModeDisabled {
			t.Fatalf("ParsePoolModes(%q).Mode(kaggle)=%s want disabled", s, m.Mode(OverviewPoolKaggle))
		}
		for _, k := range []string{OverviewPoolColab, OverviewPoolDevice, OverviewPoolLocal} {
			if m.Mode(k) != SourceModeActive {
				t.Fatalf("ParsePoolModes(%q).Mode(%s)=%s want active", s, k, m.Mode(k))
			}
		}
	}
	for _, s := range []string{"", "   "} {
		m := ParsePoolModes(s)
		if m.Mode(OverviewPoolKaggle) != SourceModeDisabled || m.Mode(OverviewPoolColab) != SourceModeColdStandby ||
			m.Mode(OverviewPoolDevice) != SourceModeDisabled || m.Mode(OverviewPoolLocal) != SourceModeActive {
			t.Fatalf("ParsePoolModes(%q)=%v want defaults", s, m)
		}
	}
	m := ParsePoolModes(" KAGGLE = Active , colab:disabled, device:COLD_STANDBY, local:disabled, junk, a:b:c, x:bogus, :active, y:, ,transcripts=cold_standby")
	if m.Mode(OverviewPoolKaggle) != SourceModeDisabled || m.Mode(OverviewPoolColab) != SourceModeDisabled ||
		m.Mode(OverviewPoolDevice) != SourceModeColdStandby || m.Mode(OverviewPoolLocal) != SourceModeDisabled {
		t.Fatalf("overrides wrong: %v", m)
	}
	if _, ok := m["x"]; ok {
		t.Fatalf("bogus mode must be ignored: %v", m)
	}
	if _, ok := m["a"]; ok {
		t.Fatalf("three-part entry must be ignored: %v", m)
	}
	if m.Mode("session_transcripts") != SourceModeColdStandby {
		t.Fatalf("transcripts alias in parse: %v", m)
	}
	// Each valid mode value is accepted verbatim.
	for _, mode := range []SourceMode{SourceModeActive, SourceModeColdStandby, SourceModeDisabled} {
		got := ParsePoolModes("colab:" + string(mode))
		if got.Mode(OverviewPoolColab) != mode {
			t.Fatalf("mode %s not accepted: %v", mode, got)
		}
	}
}

func TestPoolModesModeLookupMutation(t *testing.T) {
	var nilModes PoolModes
	if nilModes.Mode("anything") != SourceModeActive || !nilModes.active("colab") {
		t.Fatal("nil modes must be active for non-removed keys")
	}
	if nilModes.Mode(OverviewPoolKaggle) != SourceModeDisabled || nilModes.Mode("provider_status.kaggle") != SourceModeDisabled {
		t.Fatal("nil modes kaggle must stay disabled (removed, config cannot revive)")
	}
	m := PoolModes{"colab": SourceModeColdStandby, "kaggle": SourceModeDisabled, "transcripts": SourceModeDisabled}
	cases := map[string]SourceMode{
		"colab": SourceModeColdStandby, " COLAB ": SourceModeColdStandby,
		"kaggle": SourceModeDisabled, "local": SourceModeActive, "unknown": SourceModeActive,
		"session_transcripts":   SourceModeDisabled,
		"provider_status.colab": SourceModeColdStandby, "provider_status.kaggle": SourceModeDisabled,
		"three_pool.colab": SourceModeColdStandby, "three_pool.device": SourceModeActive,
		"provider_status.unknown": SourceModeActive, "provider_status.": SourceModeActive,
		"provider_status": SourceModeActive, "": SourceModeActive,
	}
	for k, want := range cases {
		if got := m.Mode(k); got != want {
			t.Fatalf("Mode(%q)=%s want %s", k, got, want)
		}
		if m.active(k) != (want == SourceModeActive) {
			t.Fatalf("active(%q) inconsistent with Mode %s", k, want)
		}
	}
	// Direct session_transcripts entry wins over transcripts alias.
	m2 := PoolModes{"transcripts": SourceModeDisabled, "session_transcripts": SourceModeActive}
	if m2.Mode("session_transcripts") != SourceModeActive {
		t.Fatal("direct session_transcripts must win over alias")
	}
	// No alias configured: session_transcripts is active.
	if (PoolModes{}).Mode("session_transcripts") != SourceModeActive {
		t.Fatal("unconfigured session_transcripts must be active")
	}
}

func TestNormalizeDataSourceModesMutation(t *testing.T) {
	in := []DataSourceEnvelope{{Source: "x", Expected: true, Status: DataSourceStatusError, Error: "e"}}
	if out := normalizeDataSourceModes(in, nil); len(out) != 1 || out[0] != in[0] {
		t.Fatalf("nil modes must pass through unchanged: %+v", out)
	}
	one := func(e DataSourceEnvelope, modes PoolModes) []DataSourceEnvelope {
		return normalizeDataSourceModes([]DataSourceEnvelope{e}, modes)
	}
	// session_transcripts: unobserved+unconfigured -> disabled; observed stays;
	// explicit active (either key) keeps no_data visible.
	e := DataSourceEnvelope{Source: "session_transcripts", Expected: true, Status: DataSourceStatusNoData, Detail: "missing"}
	if out := one(e, DefaultPoolModes()); len(out) != 1 || out[0].Status != string(SourceModeDisabled) || out[0].Expected || out[0].Mode != string(SourceModeDisabled) {
		t.Fatalf("unobserved transcripts: %+v", out)
	}
	e.Observed = true
	if out := one(e, DefaultPoolModes()); out[0].Status != DataSourceStatusNoData || !out[0].Expected || out[0].Mode != string(SourceModeActive) {
		t.Fatalf("observed transcripts must stay: %+v", out)
	}
	e.Observed = false
	for _, modes := range []PoolModes{{"transcripts": SourceModeActive}, {"session_transcripts": SourceModeActive}} {
		if out := one(e, modes); out[0].Status != DataSourceStatusNoData || !out[0].Expected {
			t.Fatalf("explicit active transcripts %v: %+v", modes, out)
		}
	}
	if out := one(e, PoolModes{"transcripts": SourceModeColdStandby}); out[0].Status != string(SourceModeColdStandby) || out[0].Expected {
		t.Fatalf("cold transcripts: %+v", out)
	}
	// Kaggle envelopes always removed (pool removed), both source
	// spellings, whatever mode config/history carries, incl. nil modes.
	for _, src := range []string{"provider_status.kaggle", "three_pool.kaggle"} {
		ke := DataSourceEnvelope{Source: src, Expected: true, Status: DataSourceStatusNoData}
		for _, modes := range []PoolModes{DefaultPoolModes(), {"kaggle": SourceModeActive},
			{"kaggle": SourceModeColdStandby}, {"kaggle": SourceModeDisabled}, nil} {
			if out := one(ke, modes); len(out) != 0 {
				t.Fatalf("%s must be removed under modes %v: %+v", src, modes, out)
			}
		}
	}
	// provider_status aggregate follows colab (sole expected pool) when
	// colab is non-active; a historical kaggle entry changes nothing.
	pe := DataSourceEnvelope{Source: "provider_status", Expected: true, Status: DataSourceStatusNoData}
	if out := one(pe, DefaultPoolModes()); out[0].Status != string(SourceModeColdStandby) || out[0].Expected {
		t.Fatalf("provider_status both non-active: %+v", out)
	}
	if out := one(pe, PoolModes{"colab": SourceModeActive, "kaggle": SourceModeDisabled}); out[0].Status != DataSourceStatusNoData || !out[0].Expected || out[0].Mode != string(SourceModeActive) {
		t.Fatalf("provider_status colab active: %+v", out)
	}
	if out := one(pe, PoolModes{"colab": SourceModeColdStandby, "kaggle": SourceModeActive}); out[0].Status != string(SourceModeColdStandby) || out[0].Expected || out[0].Mode != string(SourceModeColdStandby) {
		t.Fatalf("provider_status follows colab, kaggle config cannot revive: %+v", out)
	}
	if out := one(pe, PoolModes{"colab": SourceModeDisabled, "kaggle": SourceModeColdStandby}); out[0].Status != string(SourceModeDisabled) || out[0].Expected {
		t.Fatalf("provider_status colab disabled: %+v", out)
	}
	// Non-active ok envelope: status stays ok, expected cleared, mode set.
	okE := DataSourceEnvelope{Source: "provider_status.colab", Expected: true, Observed: true, Status: DataSourceStatusOK}
	if out := one(okE, DefaultPoolModes()); out[0].Status != DataSourceStatusOK || out[0].Expected || out[0].Mode != string(SourceModeColdStandby) {
		t.Fatalf("non-active ok: %+v", out)
	}
	// Non-active error: error moved into detail exactly once.
	errE := DataSourceEnvelope{Source: "provider_status.colab", Expected: true, Status: DataSourceStatusError, Error: "boom", Detail: "ctx"}
	if out := one(errE, DefaultPoolModes()); out[0].Status != string(SourceModeColdStandby) || out[0].Error != "" || out[0].Detail != "ctx boom" {
		t.Fatalf("non-active error detail: %+v", out)
	}
	errE.Detail = "ctx boom already"
	if out := one(errE, DefaultPoolModes()); out[0].Detail != "ctx boom already" {
		t.Fatalf("detail must not duplicate error: %+v", out)
	}
	errE.Detail = ""
	if out := one(errE, DefaultPoolModes()); out[0].Detail != "boom" {
		t.Fatalf("empty detail gets error: %+v", out)
	}
	errE.Error = ""
	if out := one(errE, DefaultPoolModes()); out[0].Detail != "" || out[0].Status != string(SourceModeColdStandby) {
		t.Fatalf("no error to move: %+v", out)
	}
	// Active envelopes of every status pass through untouched apart from mode.
	for _, st := range []string{DataSourceStatusOK, DataSourceStatusNoData, DataSourceStatusError, DataSourceStatusStale} {
		ae := DataSourceEnvelope{Source: "backends_probe", Expected: true, Status: st, Error: "x", Detail: "d"}
		if out := one(ae, DefaultPoolModes()); out[0].Status != st || !out[0].Expected || out[0].Error != "x" || out[0].Detail != "d" || out[0].Mode != string(SourceModeActive) {
			t.Fatalf("active %s must pass through: %+v", st, out)
		}
	}
}

func TestApplyPoolModesMutation(t *testing.T) {
	applyPoolModes(nil, DefaultPoolModes()) // must not panic
	ovNil := &OverviewSummary{Pools: []OverviewPool{
		{Pool: OverviewPoolKaggle, Total: 3}, {Pool: OverviewPoolLocal, Total: 2},
	}, DataSources: []DataSourceEnvelope{
		{Source: "three_pool.kaggle", Expected: true, Status: DataSourceStatusError},
		{Source: "backends_probe", Expected: true, Status: DataSourceStatusOK},
	}}
	applyPoolModes(ovNil, nil)
	if len(ovNil.Pools) != 1 || ovNil.Pools[0].Pool != OverviewPoolLocal {
		t.Fatalf("nil modes must still drop kaggle pool only: %+v", ovNil)
	}
	if len(ovNil.DataSources) != 1 || ovNil.DataSources[0].Source != "backends_probe" {
		t.Fatalf("nil modes must still drop kaggle envelope only: %+v", ovNil.DataSources)
	}
	mkPool := func(pool string, online int) OverviewPool {
		return OverviewPool{Pool: pool, Label: "orig-" + pool, Online: online, Offline: 1, Total: online + 1,
			Active: 2, MaxJobs: 3, Sessions: 4, MaxSessions: 5, Incomplete: true, IncompleteNote: "n",
			DataSourceMissing: true, DataSourceStale: true, SessionsStatus: DataSourceStatusError,
			SessionsError: "sess-err", SupplyStatus: DataSourceStatusError, SupplyError: "sup-err"}
	}
	ov := &OverviewSummary{Pools: []OverviewPool{
		mkPool(OverviewPoolLocal, 2), mkPool(OverviewPoolColab, 0), mkPool(OverviewPoolKaggle, 7), mkPool(OverviewPoolDevice, 1),
	}, SupplyStatus: DataSourceStatusError, SupplyError: "agg"}
	applyPoolModes(ov, DefaultPoolModes())
	if poolByKey(ov, OverviewPoolKaggle) != nil || len(ov.Pools) != 3 {
		t.Fatalf("kaggle disabled must be removed: %+v", ov.Pools)
	}
	colab := poolByKey(ov, OverviewPoolColab)
	if colab.Label != "脚本运行" || colab.SessionsStatus != string(SourceModeColdStandby) || colab.SupplyStatus != string(SourceModeColdStandby) ||
		colab.Incomplete || colab.IncompleteNote != "" || colab.DataSourceMissing || colab.DataSourceStale || colab.SupplyError != "" || colab.Mode != string(SourceModeColdStandby) {
		t.Fatalf("colab cold pool: %+v", colab)
	}
	dev := poolByKey(ov, OverviewPoolDevice)
	if dev.Label != "orig-device" || dev.SessionsStatus != string(SourceModeDisabled) || dev.SupplyStatus != string(SourceModeDisabled) || dev.Mode != string(SourceModeDisabled) {
		t.Fatalf("device disabled pool (online>0 must not revive disabled): %+v", dev)
	}
	local := poolByKey(ov, OverviewPoolLocal)
	if local.Mode != string(SourceModeActive) || !local.Incomplete || local.SessionsStatus != DataSourceStatusError || local.SupplyStatus != DataSourceStatusError {
		t.Fatalf("active pool untouched: %+v", local)
	}
	// Totals count active only.
	if ov.Online != 2 || ov.Offline != 1 || ov.Total != 3 || ov.Active != 2 || ov.MaxJobs != 3 || ov.Sessions != 4 || ov.MaxSessions != 5 {
		t.Fatalf("totals active only: %+v", ov)
	}
	if !ov.Incomplete || !ov.DataSourceMissing || !ov.DataSourceStale ||
		strings.Join(ov.IncompletePools, ",") != "local" || strings.Join(ov.DataSourceMissingPools, ",") != "local" ||
		strings.Join(ov.DataSourceStalePools, ",") != "local" {
		t.Fatalf("active flags/pools: %+v", ov)
	}
	if ov.SessionsStatus != DataSourceStatusError || ov.SessionsError != "sess-err" || ov.SupplyStatus != DataSourceStatusError {
		t.Fatalf("worst status from active: %+v", ov)
	}
	// Cold standby with online>0 revives sessions to ok and clears error;
	// colab disabled keeps original label; kaggle cold is still removed.
	ov2 := &OverviewSummary{Pools: []OverviewPool{mkPool(OverviewPoolColab, 1), mkPool(OverviewPoolKaggle, 0)}}
	applyPoolModes(ov2, PoolModes{"colab": SourceModeColdStandby, "kaggle": SourceModeColdStandby})
	if c := poolByKey(ov2, OverviewPoolColab); c.SessionsStatus != DataSourceStatusOK || c.SessionsError != "" || c.Label != "脚本运行" {
		t.Fatalf("cold online>0 revive: %+v", c)
	}
	if k := poolByKey(ov2, OverviewPoolKaggle); k != nil || len(ov2.Pools) != 1 {
		t.Fatalf("kaggle cold must be removed, not kept: %+v", ov2.Pools)
	}
	if ov2.Total != 0 || ov2.SessionsStatus != DataSourceStatusOK || ov2.SessionsError != "" {
		t.Fatalf("no active pools totals/status: %+v", ov2)
	}
	ov3 := &OverviewSummary{Pools: []OverviewPool{mkPool(OverviewPoolColab, 5)}}
	applyPoolModes(ov3, PoolModes{"colab": SourceModeDisabled})
	if c := poolByKey(ov3, OverviewPoolColab); c.Label != "orig-colab" || c.SessionsStatus != string(SourceModeDisabled) {
		t.Fatalf("colab disabled label/status: %+v", c)
	}
}

func TestApplyPoolModesWorstStatusMutation(t *testing.T) {
	pool := func(name, sess, supply string) OverviewPool {
		return OverviewPool{Pool: name, Total: 1, Online: 1, SessionsStatus: sess, SessionsError: "e-" + name, SupplyStatus: supply}
	}
	// Severity ladder: stale < no_data < error, for sessions and supply.
	ov := &OverviewSummary{Pools: []OverviewPool{
		pool(OverviewPoolLocal, DataSourceStatusStale, DataSourceStatusStale),
		pool(OverviewPoolColab, DataSourceStatusNoData, DataSourceStatusOK),
	}, SupplyStatus: DataSourceStatusOK}
	applyPoolModes(ov, PoolModes{})
	if ov.SessionsStatus != DataSourceStatusNoData || ov.SessionsError != "e-colab" || ov.SupplyStatus != DataSourceStatusStale {
		t.Fatalf("worst stale/no_data: %+v", ov)
	}
	ov = &OverviewSummary{Pools: []OverviewPool{
		pool(OverviewPoolLocal, DataSourceStatusNoData, DataSourceStatusNoData),
		pool(OverviewPoolColab, DataSourceStatusError, DataSourceStatusError),
	}}
	applyPoolModes(ov, PoolModes{})
	if ov.SessionsStatus != DataSourceStatusError || ov.SupplyStatus != DataSourceStatusError {
		t.Fatalf("worst error: %+v", ov)
	}
	// Equal severity keeps the first pool's error.
	ov = &OverviewSummary{Pools: []OverviewPool{
		pool(OverviewPoolLocal, DataSourceStatusError, DataSourceStatusOK),
		pool(OverviewPoolColab, DataSourceStatusError, DataSourceStatusOK),
	}}
	applyPoolModes(ov, PoolModes{})
	if ov.SessionsError != "e-local" {
		t.Fatalf("equal severity first wins: %+v", ov)
	}
	// All ok: sessions ok, supply ok overrides aggregate error.
	ov = &OverviewSummary{Pools: []OverviewPool{pool(OverviewPoolLocal, DataSourceStatusOK, DataSourceStatusOK)},
		SupplyStatus: DataSourceStatusError, SupplyError: "agg"}
	applyPoolModes(ov, PoolModes{})
	if ov.SessionsStatus != DataSourceStatusOK || ov.SupplyStatus != DataSourceStatusOK {
		t.Fatalf("all ok: %+v", ov)
	}
	// No active pool + aggregate supply error with message: cleared to ok.
	ov = &OverviewSummary{Pools: []OverviewPool{pool(OverviewPoolColab, DataSourceStatusError, DataSourceStatusError)},
		SupplyStatus: DataSourceStatusError, SupplyError: "agg"}
	applyPoolModes(ov, DefaultPoolModes())
	if ov.SupplyStatus != DataSourceStatusOK || ov.SupplyError != "" {
		t.Fatalf("no active supply error cleared: %+v", ov)
	}
	// No active pool + aggregate supply error without message: left as-is.
	ov = &OverviewSummary{Pools: []OverviewPool{pool(OverviewPoolColab, DataSourceStatusError, DataSourceStatusError)},
		SupplyStatus: DataSourceStatusError}
	applyPoolModes(ov, DefaultPoolModes())
	if ov.SupplyStatus != DataSourceStatusError {
		t.Fatalf("supply error without message stays: %+v", ov)
	}
	// Empty pools: totals zero, sessions ok.
	ov = &OverviewSummary{Total: 9, SessionsStatus: DataSourceStatusError, SessionsError: "x"}
	applyPoolModes(ov, DefaultPoolModes())
	if ov.Total != 0 || ov.SessionsStatus != DataSourceStatusOK || ov.SessionsError != "" || len(ov.Pools) != 0 {
		t.Fatalf("empty pools: %+v", ov)
	}
	// MaxSessionsUnknown propagates from active only.
	p := pool(OverviewPoolLocal, DataSourceStatusOK, DataSourceStatusOK)
	p.MaxSessionsUnknown = true
	ov = &OverviewSummary{Pools: []OverviewPool{p}}
	applyPoolModes(ov, PoolModes{})
	if !ov.MaxSessionsUnknown {
		t.Fatalf("max sessions unknown: %+v", ov)
	}
}

func TestStatusSeverityMutation(t *testing.T) {
	want := map[string]int{
		DataSourceStatusError: 3, DataSourceStatusNoData: 2, DataSourceStatusStale: 1,
		DataSourceStatusOK: 0, "": 0, string(SourceModeColdStandby): 0, string(SourceModeDisabled): 0, "bogus": 0,
	}
	for s, w := range want {
		if got := statusSeverity(s); got != w {
			t.Fatalf("statusSeverity(%q)=%d want %d", s, got, w)
		}
	}
	if !(statusSeverity(DataSourceStatusError) > statusSeverity(DataSourceStatusNoData) &&
		statusSeverity(DataSourceStatusNoData) > statusSeverity(DataSourceStatusStale) &&
		statusSeverity(DataSourceStatusStale) > statusSeverity(DataSourceStatusOK)) {
		t.Fatal("severity ordering error>no_data>stale>ok")
	}
}
