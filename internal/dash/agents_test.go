package dash

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/agents"
)

// setupAgentsDash 构造一个启用 Agents 视图的 collector（admin 回退账号）。
func setupAgentsDash(t *testing.T) (*Collector, string, string, string) {
	t.Helper()
	dir := t.TempDir()
	manifest := filepath.Join(dir, "remote-agents.yaml")
	ops := filepath.Join(dir, "agent-ops.jsonl")
	status := filepath.Join(dir, "agent-status.json")

	// 预置一个 manifest：codebuddy-remote 按需。
	if err := agents.SaveManifest(manifest, &agents.Manifest{Agents: []agents.ManifestAgent{
		{RegistryID: "codebuddy-remote", Resident: false, Adapter: "/work/codebuddy", Pin: "2.187.0"},
		{RegistryID: "pi-remote", Resident: true},
	}}); err != nil {
		t.Fatal(err)
	}
	// 预置状态文件：codebuddy 已加载 + 冒烟通过。
	if err := agents.SaveStatusFile(status, &agents.AgentStatusFile{Agents: []agents.AgentStatusRec{
		{RegistryID: "codebuddy-remote", Registration: agents.RegLoaded, Smoke: &agents.SmokeResult{OK: true, ToolCalls: 2}},
	}}); err != nil {
		t.Fatal(err)
	}

	rt := loadRouter(t, `{"name":"local","local":true,"priority":0}`)
	st, _ := NewAdminStore("", "", "admin", "pw")
	c := New(rt, Config{
		History:            5,
		AdminStore:         st,
		AgentsOn:           true,
		AgentsManifestPath: manifest,
		AgentOpsPath:       ops,
		AgentStatusPath:    status,
	})
	return c, manifest, ops, status
}

func TestAgentsViewGET(t *testing.T) {
	c, _, _, _ := setupAgentsDash(t)
	srv := httptest.NewServer(c.Handler(""))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/api/agents")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	var v AgentsView
	if err := json.NewDecoder(resp.Body).Decode(&v); err != nil {
		t.Fatal(err)
	}
	if !v.Enabled {
		t.Error("Agents 应启用")
	}
	byID := map[string]agents.AgentRow{}
	for _, r := range v.Rows {
		byID[r.RegistryID] = r
	}
	cb, ok := byID["codebuddy-remote"]
	if !ok {
		t.Fatal("缺 codebuddy-remote 行")
	}
	if !cb.HasDriver {
		t.Error("codebuddy 应有驱动")
	}
	if cb.Registration != agents.RegLoaded {
		t.Errorf("注册态 = %q", cb.Registration)
	}
	if cb.Smoke == nil || !cb.Smoke.OK {
		t.Error("冒烟状态未带入")
	}
	pi := byID["pi-remote"]
	if !pi.Resident {
		t.Error("pi 应常驻")
	}
}

func TestAgentsViewShowsUnloadedAsStopped(t *testing.T) {
	dir := t.TempDir()
	manifest := filepath.Join(dir, "m.yaml")
	status := filepath.Join(dir, "s.json")
	if err := agents.SaveManifest(manifest, &agents.Manifest{Agents: []agents.ManifestAgent{{RegistryID: "codebuddy-remote"}}}); err != nil {
		t.Fatal(err)
	}
	if err := agents.SaveStatusFile(status, &agents.AgentStatusFile{Agents: []agents.AgentStatusRec{{RegistryID: "codebuddy-remote", Registration: agents.RegUnloaded}}}); err != nil {
		t.Fatal(err)
	}
	rows := agents.BuildRows(&agents.Manifest{Agents: []agents.ManifestAgent{{RegistryID: "codebuddy-remote"}}}, &agents.AgentStatusFile{Agents: []agents.AgentStatusRec{{RegistryID: "codebuddy-remote", Registration: agents.RegUnloaded}}})
	var found *agents.AgentRow
	for i := range rows {
		if rows[i].RegistryID == "codebuddy-remote" {
			found = &rows[i]
			break
		}
	}
	if found == nil || found.Registration != agents.RegUnloaded {
		t.Fatalf("unloaded agent row = %+v", rows)
	}
}

func TestAgentsDisabled(t *testing.T) {
	rt := loadRouter(t, `{"name":"local","local":true,"priority":0}`)
	c := New(rt, Config{History: 5}) // 未启用 agents
	srv := httptest.NewServer(c.Handler(""))
	defer srv.Close()
	resp, err := http.Get(srv.URL + "/api/agents")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("未启用时 status = %d，期望 503", resp.StatusCode)
	}
}

func TestAgentsPOSTRequiresAdminAndCSRF(t *testing.T) {
	c, _, ops, _ := setupAgentsDash(t)
	srv := httptest.NewServer(c.Handler("admin:pw"))
	defer srv.Close()

	body := `{"kind":"load","registry_id":"codebuddy-remote"}`

	// 无 CSRF 头 → 403，且不写队列。
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/agents", strings.NewReader(body))
	req.SetBasicAuth("admin", "pw")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("缺 CSRF 头 status = %d，期望 403", resp.StatusCode)
	}
	if _, err := os.Stat(ops); err == nil {
		t.Error("被拒绝的请求不应写队列")
	}

	// 带 CSRF → 200，队列有 1 条 pending。
	req2, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/agents", strings.NewReader(body))
	req2.SetBasicAuth("admin", "pw")
	req2.Header.Set("X-Bridge-Dash", "1")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("admin+CSRF status = %d", resp2.StatusCode)
	}
	read, err := agents.ReadOps(ops, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(read) != 1 {
		t.Fatalf("队列应有 1 条，得到 %d", len(read))
	}
	if read[0].Kind != agents.OpLoad || read[0].RegistryID != "codebuddy-remote" {
		t.Errorf("队列内容不对: %+v", read[0])
	}
	if read[0].Actor != "admin" {
		t.Errorf("actor = %q", read[0].Actor)
	}
	if read[0].Status != agents.OpPending {
		t.Errorf("status = %q", read[0].Status)
	}
}

func TestAgentsPOSTViewerDenied(t *testing.T) {
	dir := t.TempDir()
	af := filepath.Join(dir, "admins.json")
	st, _ := NewAdminStore(af, "", "", "")
	st.UpsertUser("boss", "pw", RoleAdmin)
	st.UpsertUser("watcher", "pw", RoleViewer)
	manifest := filepath.Join(dir, "m.yaml")
	ops := filepath.Join(dir, "ops.jsonl")
	agents.SaveManifest(manifest, &agents.Manifest{Agents: []agents.ManifestAgent{{RegistryID: "codebuddy-remote"}}})
	rt := loadRouter(t, `{"name":"local","local":true,"priority":0}`)
	c := New(rt, Config{History: 5, AdminStore: st, AgentsOn: true,
		AgentsManifestPath: manifest, AgentOpsPath: ops, AgentStatusPath: filepath.Join(dir, "s.json")})
	srv := httptest.NewServer(c.Handler(""))
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/agents",
		strings.NewReader(`{"kind":"unload","registry_id":"codebuddy-remote"}`))
	req.SetBasicAuth("watcher", "pw")
	req.Header.Set("X-Bridge-Dash", "1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer 写操作 status = %d，期望 403", resp.StatusCode)
	}
	if _, err := os.Stat(ops); err == nil {
		t.Error("viewer 被拒后不应写队列")
	}
}

func TestAgentsPOSTRejectsBadKindAndUnknown(t *testing.T) {
	c, _, _, _ := setupAgentsDash(t)
	srv := httptest.NewServer(c.Handler("admin:pw"))
	defer srv.Close()

	cases := []string{
		`{"kind":"bogus","registry_id":"codebuddy-remote"}`,
		`{"kind":"load","registry_id":"no-such-agent"}`,
		`{"kind":"resident","registry_id":"codebuddy-remote"}`, // 缺 args.resident
	}
	for _, body := range cases {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/agents", strings.NewReader(body))
		req.SetBasicAuth("admin", "pw")
		req.Header.Set("X-Bridge-Dash", "1")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("body %s → status %d，期望 400", body, resp.StatusCode)
		}
	}
}

func TestAgentsPOSTResidentOp(t *testing.T) {
	c, _, ops, _ := setupAgentsDash(t)
	srv := httptest.NewServer(c.Handler("admin:pw"))
	defer srv.Close()

	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/api/agents",
		strings.NewReader(`{"kind":"resident","registry_id":"codebuddy-remote","args":{"resident":true}}`))
	req.SetBasicAuth("admin", "pw")
	req.Header.Set("X-Bridge-Dash", "1")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	read, _ := agents.ReadOps(ops, 0)
	if len(read) != 1 || read[0].Kind != agents.OpResident {
		t.Fatalf("resident 操作未入队: %+v", read)
	}
	if v, ok := read[0].Args["resident"].(bool); !ok || !v {
		t.Errorf("args.resident = %v", read[0].Args["resident"])
	}
}
