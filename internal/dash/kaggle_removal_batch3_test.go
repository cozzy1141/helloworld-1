package dash

import (
	"encoding/json"
	"strings"
	"testing"

	sessionlog "github.com/stickland1101/bridge/internal/session"
	"github.com/stickland1101/bridge/internal/supplyread"
	"github.com/stickland1101/bridge/internal/tasklog"
)

// kaggle-removal batch3: relay registry + 历史 tasks/alerts 残留面。
// S1 happy: Snapshot JSON 全文无 kaggle（relay members/backends/backend_states、
// tasks、sessions/failures、providers、supply_alerts、relay_agents by_pool）。
// S2 boundary: 历史行兼容读不崩，非 kaggle 行保留。
// S3 error: 配置残留 kaggle* 不复活（relay 侧测在 internal/relay 与 cmd/bridge）。
// S6 behavior: 概览/relay 明细无 kaggle chip（JSON 断言代页面文本）。
// S7 lifecycle: 移除后历史行不出 state，恢复须新决策（过滤恒定）。
// S8 presentation: 过滤后空态中性，不产生 Error 信封。
func TestKaggleRemovalBatch3SnapshotScrub(t *testing.T) {
	snap := Snapshot{
		Backends: []Backend{{Name: "local-1"}, {Name: "kaggle-probe"}},
		Relay: &RelayState{OK: true, Groups: []RelayGroup{{
			ID: "18881", Members: []string{"device-a", "kaggle", "kaggle-balsercamps-2"},
			Backends: []string{"device-a", "kaggle-probe"},
			BackendStates: []RelayBackendState{
				{Name: "device-a", Listen: true},
				{Name: "kaggle-balsercamps", Listen: true},
			},
			RejectName: "kaggle-probe", Reject: "not in backend list",
		}}},
		Tasks: []tasklog.Record{
			{Trace: "t1", Backend: "device-a"},
			{Trace: "t2", Backend: "kaggle-balsercamps-3"},
			{Trace: "t3", Backend: "device-a", RejectedCode: map[string]string{"kaggle": "pool_down", "device-a": "busy"}},
		},
		Sessions: []sessionlog.Session{{ID: "s1", Backend: "device-a"}, {ID: "s2", Backend: "kaggle"}},
		Failures: []sessionlog.Event{{ID: "e1", Backend: "kaggle-probe"}, {ID: "e2", Backend: "device-a"}},
		Providers: []ProviderStatus{
			{Provider: "colab", Backends: []ProviderBackendStatus{{Name: "colab-1"}}},
			{Provider: "kaggle", Backends: []ProviderBackendStatus{{Name: "kaggle-1"}}},
		},
		Overview: &OverviewSummary{SupplyAlerts: []supplyread.Alert{
			{DedupeKey: "pool_agents_low:kaggle", Rule: "pool_agents_low", Object: "kaggle"},
			{DedupeKey: "pool_agents_low:colab", Rule: "pool_agents_low", Object: "colab"},
		}},
		RelayAgents: supplyread.RelayAgentsSummary{
			Status: "ok", ByPool: map[string]int{"colab": 2, "kaggle": 7}, Total: 9,
		},
	}
	sanitizeSnapshotRemovedSource(&snap, nil)
	raw, err := json.Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "kaggle") {
		t.Fatalf("snapshot JSON 残留 kaggle: %s", raw)
	}
	if len(snap.Relay.Groups[0].Members) != 1 || len(snap.Tasks) != 3 || len(snap.Sessions) != 2 {
		t.Fatalf("非 kaggle 行应保留: members=%v tasks=%d sessions=%d",
			snap.Relay.Groups[0].Members, len(snap.Tasks), len(snap.Sessions))
	}
}

func TestKaggleRemovalBatch3RelayScrubNilSafe(t *testing.T) {
	sanitizeRelayState(nil)
	st := &RelayState{Groups: []RelayGroup{{ID: "1", Members: []string{"Kaggle-X", " device-b "}}}}
	sanitizeRelayState(st)
	if len(st.Groups[0].Members) != 1 {
		t.Fatalf("大小写 kaggle 成员应过滤: %v", st.Groups[0].Members)
	}
}
