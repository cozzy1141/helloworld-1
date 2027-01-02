package dash

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// Mutation-strengthening for fix2 branches (slow-lane gremlins gate).
// Then unchanged: assertions only pin frozen S1-S8 semantics.

func TestFix2NormalizeLaneQueueAndTranscriptsMutation(t *testing.T) {
	one := func(e DataSourceEnvelope, modes PoolModes) DataSourceEnvelope {
		out := normalizeDataSourceModes([]DataSourceEnvelope{e}, modes)
		if len(out) != 1 {
			t.Fatalf("want 1 envelope, got %+v", out)
		}
		return out[0]
	}
	lq := DataSourceEnvelope{Source: "lane_queue", Expected: true, Status: DataSourceStatusNoData, Detail: "lane_queue 尚未初始化"}
	if got := one(lq, DefaultPoolModes()); got.Status != string(SourceModeDisabled) || got.Expected {
		t.Fatalf("uninitialized lane_queue must be disabled: %+v", got)
	}
	lqObs := lq
	lqObs.Observed = true
	if got := one(lqObs, DefaultPoolModes()); got.Status != DataSourceStatusNoData || !got.Expected {
		t.Fatalf("observed lane_queue must stay: %+v", got)
	}
	lqOther := lq
	lqOther.Detail = "读取失败"
	// fix3 supersede: lane_queue 未观测 no_data 不论 detail 文案均标停用
	// （生产 detail 有尚未观测/domain 视图等变体）；真 error 仍红（下）。
	if got := one(lqOther, DefaultPoolModes()); got.Status != string(SourceModeDisabled) || got.Expected {
		t.Fatalf("lane_queue unobserved any detail must be disabled (fix3): %+v", got)
	}
	if got := one(lq, PoolModes{"lane_queue": SourceModeActive}); got.Status != DataSourceStatusNoData || !got.Expected {
		t.Fatalf("explicit active lane_queue must stay: %+v", got)
	}
	lqErr := lq
	lqErr.Status = DataSourceStatusError
	if got := one(lqErr, DefaultPoolModes()); got.Status != DataSourceStatusError || !got.Expected {
		t.Fatalf("lane_queue error must stay red: %+v", got)
	}
	tr := DataSourceEnvelope{Source: "session_transcripts", Expected: true, Status: DataSourceStatusError, Error: "perm"}
	if got := one(tr, DefaultPoolModes()); got.Status != DataSourceStatusError || !got.Expected {
		t.Fatalf("transcripts true error must stay: %+v", got)
	}
	trObs := DataSourceEnvelope{Source: "session_transcripts", Expected: true, Observed: true, Status: DataSourceStatusNoData}
	if got := one(trObs, DefaultPoolModes()); got.Status != DataSourceStatusNoData || !got.Expected {
		t.Fatalf("observed transcripts must stay: %+v", got)
	}
	agg := DataSourceEnvelope{Source: "provider_status", Expected: true, Status: DataSourceStatusNoData}
	if got := one(agg, PoolModes{"colab": SourceModeActive}); got.Status != DataSourceStatusNoData || !got.Expected {
		t.Fatalf("provider_status colab active must stay: %+v", got)
	}
	if got := one(agg, PoolModes{"colab": SourceModeDisabled}); got.Status != string(SourceModeDisabled) || got.Expected {
		t.Fatalf("provider_status colab disabled: %+v", got)
	}
}

func TestFix2PresenceMessagesMutation(t *testing.T) {
	src := func(key string, n int64) ReconcileSource {
		return ReconcileSource{Key: key, Label: key, Status: DataSourceStatusOK, Count: &n}
	}
	c := buildCheck("k", src("reg", 0), src("relay", 1), "presence_left")
	if c.Status != "ok" || !strings.Contains(c.Message, "执行端空闲") || c.Kind != "presence" {
		t.Fatalf("idle presence: %+v", c)
	}
	c = buildCheck("k", src("reg", 1), src("relay", 1), "presence_left")
	if c.Status != "ok" || !strings.Contains(c.Message, "存在性一致") {
		t.Fatalf("both present: %+v", c)
	}
	c = buildCheck("k", src("reg", 0), src("relay", 0), "presence_left")
	if c.Status != "ok" || !strings.Contains(c.Message, "存在性一致") {
		t.Fatalf("both zero: %+v", c)
	}
	c = buildCheck("k", src("reg", 2), src("relay", 0), "presence_left")
	if c.Status != "mismatch" || !strings.Contains(c.Message, "有占用无执行端注册") {
		t.Fatalf("occupied no registry: %+v", c)
	}
	c = buildCheck("k", src("relay", 0), src("codeg", 1), "presence_right")
	if c.Status != "mismatch" {
		t.Fatalf("presence_right occupied: %+v", c)
	}
	c = buildCheck("k", src("relay", 1), src("codeg", 0), "presence_right")
	if c.Status != "ok" || !strings.Contains(c.Message, "执行端空闲") {
		t.Fatalf("presence_right idle: %+v", c)
	}
	// numeric: both-positive delta degraded diagnostic; left>0 right=0 mismatch; equal ok.
	c = buildCheck("k", src("reg", 2), src("codeg", 3), "numeric")
	if c.Status != "degraded" || !strings.Contains(c.Message, "仅诊断") {
		t.Fatalf("numeric delta: %+v", c)
	}
	c = buildCheck("k", src("reg", 2), src("codeg", 0), "numeric")
	if c.Status != "mismatch" {
		t.Fatalf("numeric right zero: %+v", c)
	}
	c = buildCheck("k", src("reg", 0), src("codeg", 3), "numeric")
	if c.Status != "degraded" {
		t.Fatalf("numeric left zero right positive is diagnostic: %+v", c)
	}
	c = buildCheck("k", src("reg", 3), src("codeg", 3), "numeric")
	if c.Status != "ok" {
		t.Fatalf("numeric equal: %+v", c)
	}
}

func TestFix2SentinelMarkerPathMutation(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("COLAB_LAB_SENTINEL_STATE", "")
	dir := filepath.Join(home, ".local", "state", "colab-lab")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	cur := filepath.Join(dir, "leased-sentinel.json")
	if got := sentinelMarkerPath(); got != cur {
		t.Fatalf("default path=%q want %q", got, cur)
	}
	legacy := filepath.Join(dir, removedProviderKey+"-sentinel.json")
	if err := os.WriteFile(legacy, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := sentinelMarkerPath(); got != legacy {
		t.Fatalf("legacy fallback=%q want %q", got, legacy)
	}
	if err := os.WriteFile(cur, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := sentinelMarkerPath(); got != cur {
		t.Fatalf("new name wins=%q want %q", got, cur)
	}
	t.Setenv("COLAB_LAB_SENTINEL_STATE", "/tmp/custom-sentinel.json")
	if got := sentinelMarkerPath(); got != "/tmp/custom-sentinel.json" {
		t.Fatalf("env override=%q", got)
	}
}

func TestFix2RemovedSourceHelpersMutation(t *testing.T) {
	if sourceBaseKey("provider_status.colab") != "colab" ||
		sourceBaseKey("three_pool.modelscope-cn") != "modelscope-cn" ||
		sourceBaseKey(" COLAB ") != "colab" ||
		sourceBaseKey("provider_status.three_pool.colab") != "colab" {
		t.Fatal("sourceBaseKey prefix stripping")
	}
	if !isRemovedSource("provider_status."+removedProviderKey) ||
		!isRemovedSource("three_pool."+removedProviderKey) ||
		!isRemovedSource(removedProviderKey) ||
		isRemovedSource("provider_status.colab") || isRemovedSource("") {
		t.Fatal("isRemovedSource")
	}
	cards := []Backend{
		{Name: "colab-a", Kind: "colab"},
		{Name: removedProviderKey + "-a"},
		{Name: "gpu-y", Provider: removedProviderKey},
		{Name: "gpu-z", RuntimeKind: removedProviderKey},
		{Name: "edge-1", Kind: "server"},
	}
	out := filterRemovedProviderCards(cards)
	if len(out) != 2 || out[0].Name != "colab-a" || out[1].Name != "edge-1" {
		t.Fatalf("filterRemovedProviderCards: %+v", out)
	}
}

func TestFix2ReconcileSummaryMutation(t *testing.T) {
	now := int64(1_800_000_000)
	reg := &SessionRegistry{Known: true, Live: 0, LiveByPool: map[string]int64{OverviewPoolColab: 0}, UpdatedAt: now}
	relay := &RelayState{Observed: true, Reported: true, Updated: now, Groups: []RelayGroup{{ID: "g", Enabled: true, Agents: 1, Members: []string{"colab-a"}}}}
	disabled := &CodegConnections{Status: string(SourceModeDisabled), Detail: "停用·未接线"}
	rc := buildSessionReconciliation(reg, "", relay, disabled, now)
	if rc == nil || !rc.OK || rc.Mismatch || rc.Degraded {
		t.Fatalf("idle + codeg disabled must be ok: %+v", rc)
	}
	if len(rc.Checks) != 1 || rc.Checks[0].Key != "registry_vs_relay" {
		t.Fatalf("codeg disabled: only registry_vs_relay check: %+v", rc.Checks)
	}
	if strings.Contains(rc.Summary, "No Data") || strings.Contains(rc.Summary, "失配") {
		t.Fatalf("summary must not red disabled/idle: %q", rc.Summary)
	}
	// registry error source degrades with Error label.
	rc = buildSessionReconciliation(nil, "boom", relay, disabled, now)
	if rc.OK || !rc.Degraded || !strings.Contains(rc.Summary, "Error") {
		t.Fatalf("registry error summary: %+v", rc)
	}
	// occupied with no relay registration mismatches.
	reg.Live = 2
	relay.Groups[0].Agents = 0
	rc = buildSessionReconciliation(reg, "", relay, disabled, now)
	if !rc.Mismatch || rc.OK {
		t.Fatalf("occupied no relay must mismatch: %+v", rc)
	}
	// codeg active numeric both-positive: degraded check, summary not degraded.
	relay.Groups[0].Agents = 1
	reg.Live = 2
	three := int64(3)
	codeg := &CodegConnections{Status: DataSourceStatusOK, Known: true, Count: &three, UpdatedAt: now}
	rc = buildSessionReconciliation(reg, "", relay, codeg, now)
	if rc.Mismatch || rc.Degraded || !rc.OK {
		t.Fatalf("numeric diagnostic must not degrade summary: %+v", rc)
	}
	if len(rc.Checks) != 3 {
		t.Fatalf("codeg active: 3 checks: %+v", rc.Checks)
	}
	// codeg zero with live sessions: mismatch.
	zero := int64(0)
	codeg.Count = &zero
	rc = buildSessionReconciliation(reg, "", relay, codeg, now)
	if !rc.Mismatch || rc.OK {
		t.Fatalf("codeg zero occupied must mismatch: %+v", rc)
	}
}

func TestFix2ThreePoolExpectedMutation(t *testing.T) {
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	cfg := Config{
		History:         5,
		SchedPolicyPath: policy,
		LeasesPath:      leases,
		PoolModes:       DefaultPoolModes(),
	}
	isolateColabStatePaths(t, &cfg)
	c := New(loadRouter(t, ""), cfg)
	snap := c.Refresh(context.Background())
	bySource := map[string]DataSourceEnvelope{}
	for _, e := range snap.DataSources {
		bySource[e.Source] = e
		if strings.Contains(e.Source, removedProviderKey) {
			t.Fatalf("removed envelope residual: %+v", e)
		}
	}
	for _, src := range []string{"three_pool.modelscope-cn", "three_pool.modelscope-ai"} {
		e, ok := bySource[src]
		if !ok {
			continue // source may be absent when unconfigured; absence is not red
		}
		if e.Expected {
			t.Fatalf("%s disabled by default must not be expected: %+v", src, e)
		}
	}
	if e, ok := bySource["codeg_connections"]; ok {
		if e.Expected || e.Status != string(SourceModeDisabled) {
			t.Fatalf("codeg default disabled envelope: %+v", e)
		}
	}
	if snap.CodegConnections == nil || snap.CodegConnections.Status != string(SourceModeDisabled) ||
		!strings.Contains(snap.CodegConnections.Detail, "停用·未接线") {
		t.Fatalf("codeg disabled synthesis: %+v", snap.CodegConnections)
	}
}

func TestFix2LeaseKindWhitelistMutation(t *testing.T) {
	for _, kind := range []string{"colab", "modelscope", "leased"} {
		_, cl := leaseFromDashLease(bridgedb.DashLease{LeaseID: "l1", Backend: "b1", Kind: kind, MetadataJSON: "{}"})
		if cl == nil || cl.Kind != kind || cl.Backend != "b1" || cl.ID != "l1" {
			t.Fatalf("kind %s must produce colab lease: %+v", kind, cl)
		}
	}
	for _, kind := range []string{removedProviderKey, "resident", "device", ""} {
		l, cl := leaseFromDashLease(bridgedb.DashLease{LeaseID: "l2", Backend: "b2", Kind: kind, MetadataJSON: "{}"})
		if cl != nil {
			t.Fatalf("kind %q must not produce colab lease: %+v", kind, cl)
		}
		if l.Key != "l2" || l.Backend != "b2" {
			t.Fatalf("lease passthrough kind %q: %+v", kind, l)
		}
	}
}

func TestFix2ReconcileStaleNoDataSummaryMutation(t *testing.T) {
	now := int64(1_800_000_000)
	// No registry, no relay, codeg disabled: degraded with No Data labels,
	// disabled source excluded from missing list.
	disabled := &CodegConnections{Status: string(SourceModeDisabled), Detail: "停用·未接线"}
	rc := buildSessionReconciliation(nil, "", nil, disabled, now)
	if rc.OK || !rc.Degraded || rc.Mismatch {
		t.Fatalf("missing sources degraded not mismatch: %+v", rc)
	}
	if !strings.Contains(rc.Summary, "对账降级") || !strings.Contains(rc.Summary, "No Data") {
		t.Fatalf("summary labels: %q", rc.Summary)
	}
	if strings.Contains(rc.Summary, "Codeg") {
		t.Fatalf("disabled codeg must not appear in summary: %q", rc.Summary)
	}
	// Stale registry (old UpdatedAt) degrades with 过期 label.
	reg := &SessionRegistry{Known: true, Live: 1, LiveByPool: map[string]int64{OverviewPoolColab: 1}, UpdatedAt: now}
	relay := &RelayState{Observed: true, Reported: true, Updated: now, Stale: true, Groups: []RelayGroup{{ID: "g", Enabled: true, Agents: 1, Members: []string{"colab-a"}}}}
	rc = buildSessionReconciliation(reg, "", relay, disabled, now)
	if rc.OK || !rc.Degraded {
		t.Fatalf("stale relay degraded: %+v", rc)
	}
	if !strings.Contains(rc.Summary, "过期") && !strings.Contains(rc.Summary, "No Data") && !strings.Contains(rc.Summary, "Error") {
		t.Fatalf("stale summary label: %q", rc.Summary)
	}
}

func TestFix2NumericDegradedBoundaryMutation(t *testing.T) {
	now := int64(1_800_000_000)
	relay := &RelayState{Observed: true, Reported: true, Updated: now, Groups: []RelayGroup{{ID: "g", Enabled: true, Agents: 1, Members: []string{"colab-a"}}}}
	three := int64(3)
	codeg := &CodegConnections{Status: DataSourceStatusOK, Known: true, Count: &three, UpdatedAt: now}
	// Left 0 / right positive: degraded counts toward summary (not excluded).
	reg := &SessionRegistry{Known: true, Live: 0, LiveByPool: map[string]int64{OverviewPoolColab: 0}, UpdatedAt: now}
	rc := buildSessionReconciliation(reg, "", relay, codeg, now)
	if !rc.Degraded || rc.OK || rc.Mismatch {
		t.Fatalf("left-zero numeric delta must degrade summary: %+v", rc)
	}
	// Both positive: diagnostic only, summary stays ok.
	reg.Live = 1
	rc = buildSessionReconciliation(reg, "", relay, codeg, now)
	if rc.Degraded || !rc.OK || rc.Mismatch {
		t.Fatalf("both-positive numeric delta diagnostic only: %+v", rc)
	}
	// Left positive / right zero: mismatch.
	zero := int64(0)
	codeg.Count = &zero
	rc = buildSessionReconciliation(reg, "", relay, codeg, now)
	if !rc.Mismatch || rc.OK {
		t.Fatalf("right-zero numeric must mismatch: %+v", rc)
	}
}

func TestFix2NormalizeExplicitModesMutation(t *testing.T) {
	one := func(e DataSourceEnvelope, modes PoolModes) DataSourceEnvelope {
		out := normalizeDataSourceModes([]DataSourceEnvelope{e}, modes)
		if len(out) != 1 {
			t.Fatalf("want 1, got %+v", out)
		}
		return out[0]
	}
	tr := DataSourceEnvelope{Source: "session_transcripts", Expected: true, Status: DataSourceStatusNoData}
	for _, modes := range []PoolModes{{"transcripts": SourceModeActive}, {"session_transcripts": SourceModeActive}} {
		if got := one(tr, modes); got.Status != DataSourceStatusNoData || !got.Expected || got.Mode != string(SourceModeActive) {
			t.Fatalf("explicit active transcripts %v must stay: %+v", modes, got)
		}
	}
	if got := one(tr, PoolModes{"transcripts": SourceModeColdStandby}); got.Status != string(SourceModeColdStandby) || got.Expected {
		t.Fatalf("cold transcripts: %+v", got)
	}
	trOK := DataSourceEnvelope{Source: "session_transcripts", Expected: true, Status: DataSourceStatusOK, Observed: true}
	if got := one(trOK, DefaultPoolModes()); got.Status != DataSourceStatusOK || !got.Expected {
		t.Fatalf("observed ok transcripts: %+v", got)
	}
	lq := DataSourceEnvelope{Source: "lane_queue", Expected: true, Status: DataSourceStatusNoData, Detail: "尚未初始化"}
	if got := one(lq, PoolModes{"lane_queue": SourceModeColdStandby}); got.Status != string(SourceModeColdStandby) || got.Expected {
		t.Fatalf("cold lane_queue: %+v", got)
	}
	if got := one(lq, PoolModes{"lane_queue": SourceModeDisabled}); got.Status != string(SourceModeDisabled) || got.Expected {
		t.Fatalf("disabled lane_queue: %+v", got)
	}
	// codeg cold_standby also synthesizes disabled (non-active = not collected).
	dir := t.TempDir()
	policy, leases := writeSchedBase(t, dir)
	cfg := Config{History: 5, SchedPolicyPath: policy, LeasesPath: leases,
		PoolModes: PoolModes{"codeg_connections": SourceModeColdStandby}}
	isolateColabStatePaths(t, &cfg)
	snap := New(loadRouter(t, ""), cfg).Refresh(context.Background())
	if snap.CodegConnections == nil || snap.CodegConnections.Status != string(SourceModeDisabled) {
		t.Fatalf("codeg cold must synthesize disabled: %+v", snap.CodegConnections)
	}
}
