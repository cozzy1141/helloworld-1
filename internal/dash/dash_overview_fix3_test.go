package dash

// dash-overview-fix3 红测（2027-01-02，change_kind=ui，必需 单元/快照/E2E/回归；
// 兼 api 集成/契约面）。then_hash=8b43f204b2436c3306a4fa5b8960b80a9f8b777dd0f6e286938b43f96aedf77f
// S1 happy / S2 boundary / S3 error / S4 wiring / S5 regression /
// S6 behavior(state 文本+page 锚点断言) / S7 lifecycle / S8 presentation。
// 历史 DB 行兼容读不改库；呈现面（Snapshot 信封）不下发已移除源字样。

import (
	"encoding/json"
	"strings"
	"testing"

	sessionlog "github.com/stickland1101/bridge/internal/session"
	"github.com/stickland1101/bridge/internal/supplyread"
	"github.com/stickland1101/bridge/internal/tasklog"
	"github.com/stickland1101/bridge/internal/taskqueue"
)

func fix3Collector() *Collector {
	c := New(nil, Config{
		PoolModes:       DefaultPoolModes(),
		BridgeDBPath:    "/tmp/dash-fix3-nonexistent.db",
		DeployStateFile: "/tmp/dash-fix3-nonexistent.json",
	})
	c.snap = Snapshot{
		TS: 1_800_000_000,
		Sessions: []sessionlog.Session{{
			ID: "s1", Backend: "kaggle-1", State: "failed",
			Reason: "Kaggle lease expired on kaggle-1",
			Events: []sessionlog.Event{{ID: "s1", Kind: "end", Backend: "kaggle-1", Reason: "kaggle backend lost"}},
		}, {
			ID: "s2", Backend: "colab-1", State: "success", Reason: "colab ok",
		}},
		Failures: []sessionlog.Event{
			{ID: "f1", Kind: "end", Backend: "KAGGLE-2", Fail: true, Reason: "KAGGLE quota exhausted"},
		},
		Tasks: []tasklog.Record{{
			Phase: "end", Trace: "t1", Backend: "kaggle-1",
			Reason:       "rejected kaggle, fell back",
			RejectedCode: map[string]string{"kaggle": "quota", "kaggle-1": "offline", "colab": "busy"},
			Error:        "kaggle unreachable",
		}},
		Relay: &RelayState{OK: true, Reported: true, Groups: []RelayGroup{{
			ID: "18881", Enabled: true, Agents: 2,
			Members:  []string{"kaggle-1", "resident-1"},
			Backends: []string{"kaggle-1", "resident-1"},
			Reason:   "kaggle group drained",
			BackendStates: []RelayBackendState{
				{Name: "kaggle-1", Reject: "kaggle rejected"},
				{Name: "resident-1", Listen: true},
			},
		}}},
		SessionRegistry: &SessionRegistry{
			Known: true, Live: 1,
			LiveByPool:    map[string]int64{"kaggle": 1, "resident": 1},
			LiveByBackend: map[string]int64{"kaggle-1": 1, "resident-1": 1},
		},
		ExecQueue: []taskqueue.Ticket{{ID: "q1", Want: "kaggle", Agent: "kaggle-agent"}},
		DataSources: []DataSourceEnvelope{
			{Source: "queue", Expected: true, Status: DataSourceStatusNoData, Detail: "running=0 queued=0"},
			{Source: "lane_queue", Expected: true, Status: DataSourceStatusNoData, Detail: "lane 队列尚未观测"},
			{Source: "codeg_connections", Expected: true, Status: DataSourceStatusNoData, Detail: "停用·未接线"},
		},
	}
	return c
}

func fix3AssertNoRemoved(t *testing.T, segment string, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "kaggle") {
		t.Fatalf("%s 段 JSON 含已移除源字样: %s", segment, raw)
	}
	return string(raw)
}

// S1/S2/S4/S5/S6: Snapshot 信封逐段脱敏 + 全文 grep=0，非移除源文本原样。
func TestFix3SnapshotRemovedSourceSanitized(t *testing.T) {
	snap := fix3Collector().Snapshot()
	// 逐段断言（任务书口径）。
	fix3AssertNoRemoved(t, "sessions", snap.Sessions)
	fix3AssertNoRemoved(t, "tasks", snap.Tasks)
	fix3AssertNoRemoved(t, "relay", snap.Relay)
	fix3AssertNoRemoved(t, "failures", snap.Failures)
	fix3AssertNoRemoved(t, "overview", snap.Overview)
	fix3AssertNoRemoved(t, "session_registry", snap.SessionRegistry)
	fix3AssertNoRemoved(t, "exec_queue", snap.ExecQueue)
	fix3AssertNoRemoved(t, "data_sources", snap.DataSources)
	full := fix3AssertNoRemoved(t, "state全文", snap)
	if !strings.Contains(full, "已移除源") {
		t.Fatalf("reason 脱敏应替换为已移除源: %s", full)
	}
	// sessions: 历史行保留，reason 替换；colab 行原样（S5）。
	if len(snap.Sessions) != 2 || snap.Sessions[1].Reason != "colab ok" {
		t.Fatalf("非移除源 session 被误改: %+v", snap.Sessions)
	}
	// tasks: rejected_code 移除源键省略，colab 键保留。
	rc := snap.Tasks[0].RejectedCode
	if _, ok := rc["kaggle"]; ok {
		t.Fatalf("rejected_code 仍含 kaggle 键: %v", rc)
	}
	if rc["colab"] != "busy" {
		t.Fatalf("rejected_code colab 键应保留: %v", rc)
	}
	// relay groups: 成员过滤，resident 保留。
	g := snap.Relay.Groups[0]
	if len(g.Members) != 1 || g.Members[0] != "resident-1" {
		t.Fatalf("relay members 应过滤已移除源保留 resident: %v", g.Members)
	}
	if len(g.BackendStates) != 1 || g.BackendStates[0].Name != "resident-1" {
		t.Fatalf("relay backend_states 应过滤已移除源: %+v", g.BackendStates)
	}
	// S6 behavior 锚点：页面实义标签与停用灰字仍在，page 无移除源字样。
	if !strings.Contains(Page, "执行端内存") || strings.Contains(strings.ToLower(Page), "kaggle") {
		t.Fatal("page 锚点回归：执行端内存缺失或含已移除源字样")
	}
}

// S4/S7: overview supply_alerts 陈旧 pool_agents_low:kaggle 摘除，colab 告警保留。
func TestFix3SupplyAlertsRemovedPoolDropped(t *testing.T) {
	ov := aggregateOverviewWith(nil, overviewSources{
		PoolModes: DefaultPoolModes(),
		Supply: supplyread.Summary{Available: true, OpenAlerts: []supplyread.Alert{
			{DedupeKey: "pool_agents_low:kaggle", Rule: "pool_agents_low", Object: "kaggle", Summary: "kaggle relay_agents=0"},
			{DedupeKey: "pool_agents_low:colab", Rule: "pool_agents_low", Object: "colab", Summary: "colab relay_agents=1"},
		}},
	})
	fix3AssertNoRemoved(t, "overview.supply_alerts", ov.SupplyAlerts)
	if len(ov.SupplyAlerts) != 1 || ov.SupplyAlerts[0].Object != "colab" {
		t.Fatalf("supply_alerts 应只剩 colab 告警: %+v", ov.SupplyAlerts)
	}
}

// S3/S7/S8: queue/lane_queue 未观测标 disabled/expected=false 不计 bad；
// 真 error 保留红；显式配置 active 尊重配置（恢复路径）。
func TestFix3QueueUnobservedDisabled(t *testing.T) {
	out := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "queue", Expected: true, Status: DataSourceStatusNoData, Detail: "running=0 queued=0"},
		{Source: "lane_queue", Expected: true, Status: DataSourceStatusNoData, Detail: "lane 队列尚未观测"},
		{Source: "lane_queue", Expected: true, Status: DataSourceStatusNoData, Detail: "bridge.db lane_queue 表只读视图；未观测=No Data"},
	}, DefaultPoolModes())
	for _, e := range out {
		if e.Mode != string(SourceModeDisabled) || e.Expected || e.Status != string(SourceModeDisabled) {
			t.Fatalf("%s 未观测应 disabled/expected=false/status=disabled: %+v", e.Source, e)
		}
	}
	if n := fix2BadSources(out); n != 0 {
		t.Fatalf("queue/lane_queue 未观测不应计 bad，got %d: %+v", n, out)
	}
	// Snapshot 出口同口径（S4 wiring）。
	snap := fix3Collector().Snapshot()
	for _, e := range snap.DataSources {
		if (e.Source == "queue" || e.Source == "lane_queue") &&
			(e.Mode != string(SourceModeDisabled) || e.Expected || e.Status != string(SourceModeDisabled)) {
			t.Fatalf("Snapshot data_sources %s 未观测应 disabled: %+v", e.Source, e)
		}
	}
	// S3 反例：真 error 保留红。
	errOut := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "queue", Expected: true, Status: DataSourceStatusError, Error: "parse queue_state.json failed"},
		{Source: "lane_queue", Expected: true, Status: DataSourceStatusError, Error: "lane 队列不可读"},
	}, DefaultPoolModes())
	if n := fix2BadSources(errOut); n != 2 {
		t.Fatalf("queue/lane_queue 真 error 应计 bad=2 got %d: %+v", n, errOut)
	}
	// S7 恢复路径：显式配置 active 时未观测仍按 active 呈现（不被默认停用吞）。
	active := normalizeDataSourceModes([]DataSourceEnvelope{
		{Source: "queue", Expected: true, Status: DataSourceStatusNoData},
	}, ParsePoolModes("queue:active"))
	if len(active) != 1 || active[0].Mode != string(SourceModeActive) || !active[0].Expected {
		t.Fatalf("显式 queue:active 应尊重配置: %+v", active)
	}
	// 已移除源配置不能复活（S7）。
	if ParsePoolModes("kaggle:active").Mode("kaggle") != SourceModeDisabled {
		t.Fatal("已移除源配置 active 不应复活")
	}
}

// S8 回归（生产实测 2027-01-02）：normalize 多次调用须幂等——
// Snapshot 出口与 overview 聚合各规范化一次，第二次不得把 mode 写回 active
// （status=disabled/expected=false/mode=active 三元不一致）。
func TestFix3QueueNormalizeIdempotent(t *testing.T) {
	envs := []DataSourceEnvelope{
		{Source: "queue", Expected: true, Status: DataSourceStatusNoData},
		{Source: "lane_queue", Expected: true, Status: DataSourceStatusNoData},
	}
	once := normalizeDataSourceModes(envs, DefaultPoolModes())
	twice := normalizeDataSourceModes(once, DefaultPoolModes())
	for _, e := range twice {
		if e.Mode != string(SourceModeDisabled) || e.Expected || e.Status != string(SourceModeDisabled) {
			t.Fatalf("%s 二次规范化应保持 disabled/expected=false: %+v", e.Source, e)
		}
	}
}
