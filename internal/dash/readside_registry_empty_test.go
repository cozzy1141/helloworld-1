package dash

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

// TestReadSidePoolWithoutRegistryAndReportedSessionsIsNoData 复现 7828 新问题 1：
// 只启用 components 读侧、没有可用的 session registry，池里有 online 的 DB
// 快照卡但卡片没有真实会话数字段（metadata 无 sessions）。真请求
// GET /api/state?full=1 时该池必须显式 no_data/UNKNOWN，不能冒充 ok/sessions=0。
func TestReadSidePoolWithoutRegistryAndReportedSessionsIsNoData(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	st, err := bridgedb.Open(ctx, bridgedb.Options{Path: dbPath, Role: "test"})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.SyncDashComponents(ctx, []bridgedb.DashComponent{
		{
			Name: "colab-a", Kind: "leased", URL: "http://127.0.0.1:19101", Priority: 3,
			SessionEnabled: true, State: "active", UpdatedAt: time.Now().Unix(),
			MetadataJSON: fmt.Sprintf(`{"provider":"colab","runtime_kind":"colab","health_state":"online","health_source":"provider_status","health_observed_at":%d}`, time.Now().Unix()),
		},
		{
			Name: "kaggle-a", Kind: "leased", URL: "http://127.0.0.1:19102", Priority: 2,
			SessionEnabled: true, State: "active", UpdatedAt: time.Now().Unix(),
			MetadataJSON: fmt.Sprintf(`{"provider":"kaggle","runtime_kind":"kaggle","health_state":"online","health_source":"provider_status","health_observed_at":%d}`, time.Now().Unix()),
		},
	}, time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}

	// provider-status 文件新鲜（不是缺源），但 backends 为空：池里唯一在线卡
	// 来自 components 表，且不带真实会话数字段。
	statusDir := filepath.Join(dir, "provider-status")
	now := time.Now().Unix()
	// colab.json 新鲜 + 历史 kaggle.json 兼容读：期望池只剩 colab。
	for _, pool := range []string{OverviewPoolColab, OverviewPoolKaggle} {
		writeProviderStatus(t, statusDir, pool+".json", fmt.Sprintf(
			`{"provider":%q,"kind":"leased","updated_at":%d,"backends":[],"events":[]}`, pool, now))
	}

	t.Setenv(bridgedb.ReadEnv, "components")
	cfg := Config{
		History: 5, BridgeDBPath: dbPath, LegacySQLiteReads: true,
		ProviderStatusDir: statusDir,
		SessionEventsPath: filepath.Join(dir, "missing-events.jsonl"),
		TranscriptsDir:    filepath.Join(dir, "no-transcripts"),
		TasksPath:         filepath.Join(dir, "missing-tasks.json"),
		QueuePath:         filepath.Join(dir, "missing-queue.json"),
	}
	isolateColabStatePaths(t, &cfg)
	c := New(loadRouter(t, ""), cfg)
	c.Refresh(ctx)

	srv := httptest.NewServer(c.Handler(""))
	defer srv.Close()
	resp, err := http.Get(srv.URL + "/api/state?full=1")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/state?full=1 status=%d", resp.StatusCode)
	}
	var payload struct {
		Backends    []Backend            `json:"backends"`
		Overview    *OverviewSummary     `json:"overview"`
		DataSources []DataSourceEnvelope `json:"data_sources"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode /api/state: %v", err)
	}
	if payload.Overview == nil {
		t.Fatal("/api/state missing overview")
	}
	if len(payload.Backends) != 2 {
		t.Fatalf("expected 2 component cards, got %+v", payload.Backends)
	}
	// 历史 kaggle 组件卡仍在卡片列表（上方 2 张），但 overview 无 kaggle 池。
	for _, p := range payload.Overview.Pools {
		if p.Pool == OverviewPoolKaggle {
			t.Fatalf("overview must not contain kaggle pool: %+v", payload.Overview.Pools)
		}
	}
	if len(payload.Overview.Pools) != 3 {
		t.Fatalf("overview pools=%d want 3 (colab/local/device)", len(payload.Overview.Pools))
	}
	for _, pool := range []string{OverviewPoolColab} {
		p := overviewPoolByName(t, payload.Overview, pool)
		if p.Online != 1 {
			t.Fatalf("pool %s online=%d want 1", pool, p.Online)
		}
		if p.SessionsStatus == DataSourceStatusOK || p.SessionsStatus == "" {
			t.Fatalf("pool %s without registry/reported sessions must not be ok: %+v", pool, p)
		}
		if p.SessionsStatus != DataSourceStatusNoData || !p.Incomplete ||
			p.SessionsError == "" || p.SessionsAgeS != nil {
			t.Fatalf("pool %s must expose no_data/UNKNOWN explicitly: %+v", pool, p)
		}
	}
	requireNoEnvelope(t, payload.Overview.DataSources, "provider_status.kaggle")
	if payload.Overview.SessionsStatus == DataSourceStatusOK || payload.Overview.SessionsStatus == "" {
		t.Fatalf("overview without registry/reported sessions must not be ok: %+v", payload.Overview)
	}
}
