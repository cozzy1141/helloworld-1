package dash

import (
	"context"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
)

// actions-session-relay S6 behavior/S8 presentation: 账号卡可见接力链与
// 执行机内存面; 无样本中性 UNKNOWN/样本不足, 禁 Error 红字假上限。
func TestDashActionsRelayMemoryMarkers(t *testing.T) {
	for name, want := range map[string]string{
		"执行机内存行":     "执行机内存",
		"RSS峰值行":      "session RSS 峰值",
		"parallel上限行": "parallel 上限",
		"样本不足空态":     "样本不足",
		"接力行":         "接力",
		"无接力空态":      "无接力",
		"内存字段":        "last_runner_mem_avail_mb",
		"上限字段":        "last_parallel_limit",
	} {
		if !strings.Contains(Page, want) {
			t.Errorf("%s 缺失: Page 中找不到 %q", name, want)
		}
	}
}

// relay successor 派发接线: 畸形 checkpoint 400 fail-closed 不派空白
// successor; 合法 checkpoint 进 DispatchSuccessor (无账号 503)。
func TestDashActionsRelayCheckpointDispatch(t *testing.T) {
	dir := t.TempDir()
	st, err := NewAdminStore(filepath.Join(dir, "admins.json"), filepath.Join(dir, "audit.jsonl"), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("admin", "apw", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	c := New(loadRouter(t, ""), Config{AdminStore: st,
		ActionsAccountsPath:  filepath.Join(dir, "actions-accounts.json"),
		ActionsGitHubBaseURL: "http://127.0.0.1:1",
		ActionsTokenResolver: func(ctx context.Context, ref, repo, branch string) (string, error) {
			return "tok", nil
		}})
	h := c.Handler("")
	bad := `{"op":"dispatch","task_id":"relay-1","task_book":"book","checkpoint":{"task_id":"relay-1","phase":"purple","next":["n"],"attempt":1,"updated_at":"2027-01-02T08:00:00Z"}}`
	if w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", bad); w.Code != http.StatusBadRequest {
		t.Fatalf("bad checkpoint=%d want 400 body=%s", w.Code, w.Body.String())
	}
	for _, badCP := range []string{
		`{"op":"dispatch","task_id":"relay-1","task_book":"book","checkpoint":{}}`,
		`{"op":"dispatch","task_id":"relay-1","task_book":"book","checkpoint":null}`,
		`{"op":"dispatch","task_id":"other","task_book":"book","checkpoint":{"task_id":"relay-1","phase":"green","next":["n"],"attempt":1,"updated_at":"2027-01-02T08:00:00Z"}}`,
	} {
		if w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", badCP); w.Code != http.StatusBadRequest {
			t.Fatalf("bad checkpoint %s =%d want 400 body=%s", badCP, w.Code, w.Body.String())
		}
	}
	good := `{"op":"dispatch","task_id":"relay-1","task_book":"book","checkpoint":{"task_id":"relay-1","phase":"green","done":["a"],"next":["n"],"attempt":1,"updated_at":"2027-01-02T08:00:00Z"}}`
	if w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", good); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("good checkpoint no account=%d want 503 body=%s", w.Code, w.Body.String())
	}
}
