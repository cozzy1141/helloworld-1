package dash

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// change_kind=api: S1 add/list, S3 viewer 403 + duplicate 409, wiring via Handler.
func TestActionsAccountsAPI(t *testing.T) {
	dir := t.TempDir()
	st, err := NewAdminStore(filepath.Join(dir, "admins.json"), filepath.Join(dir, "audit.jsonl"), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("admin", "apw", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("view", "vpw", RoleViewer); err != nil {
		t.Fatal(err)
	}
	accountsPath := filepath.Join(dir, "actions-accounts.json")
	c := New(loadRouter(t, ""), Config{AdminStore: st, ActionsAccountsPath: accountsPath,
		ActionsTokenResolver: func(ctx context.Context, ref, repo, branch string) (string, error) {
			return "never-returned-token", nil
		}})
	h := c.Handler("")

	if w := doReq(h, "GET", "/api/actions/accounts", "view", "vpw", ""); w.Code != http.StatusForbidden {
		t.Fatalf("viewer GET=%d want 403 body=%s", w.Code, w.Body.String())
	}
	add := `{"op":"add","name":"cozzy1141","owner":"cozzy1141","repo":"helloworld-1","agent_branch":"feature-agent-test","token_ref":"cred://github/cozzy1141","concurrency":0}`
	w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", add)
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "never-returned-token") {
		t.Fatalf("add=%d body=%s", w.Code, w.Body.String())
	}
	if w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", add); w.Code != http.StatusConflict {
		t.Fatalf("duplicate=%d want 409 body=%s", w.Code, w.Body.String())
	}
	w = doReq(h, "GET", "/api/actions/accounts", "admin", "apw", "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "cozzy1141") ||
		!strings.Contains(w.Body.String(), `"health":"UNKNOWN"`) {
		t.Fatalf("list=%d body=%s", w.Code, w.Body.String())
	}
	raw, err := os.ReadFile(accountsPath)
	if err != nil || strings.Contains(string(raw), "never-returned-token") {
		t.Fatalf("accounts file err=%v raw=%s", err, raw)
	}
	// viewer write forbidden, table unchanged
	if w := doReq(h, "POST", "/api/actions/accounts", "view", "vpw", `{"op":"delete","id":"x"}`); w.Code != http.StatusForbidden {
		t.Fatalf("viewer POST=%d want 403", w.Code)
	}
}

// REST 形态（UI 契约，2027-01-01 ZM3 对齐）：POST 无 op=add 带 checks 回显、
// PATCH/DELETE accounts/{id}、POST accounts/{id}/dispatch-test 立即回
// dispatch_id、GET dispatches/{id} 轮询；旧 op= 形态见上测保留兼容。
func TestActionsAccountsREST(t *testing.T) {
	dir := t.TempDir()
	st, err := NewAdminStore(filepath.Join(dir, "admins.json"), filepath.Join(dir, "audit.jsonl"), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("admin", "apw", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("view", "vpw", RoleViewer); err != nil {
		t.Fatal(err)
	}
	c := New(loadRouter(t, ""), Config{AdminStore: st,
		ActionsAccountsPath:  filepath.Join(dir, "actions-accounts.json"),
		ActionsGitHubBaseURL: "http://127.0.0.1:1",
		ActionsTokenResolver: func(ctx context.Context, ref, repo, branch string) (string, error) {
			return "never-returned-token", nil
		}})
	h := c.Handler("")

	add := `{"name":"cozzy1141","owner":"cozzy1141","repo":"helloworld-1","agent_branch":"feature-agent-test","token_ref":"cred://github/cozzy1141","concurrency":0}`
	w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", add)
	if w.Code != http.StatusOK {
		t.Fatalf("REST add=%d body=%s", w.Code, w.Body.String())
	}
	var added struct {
		Account struct {
			ID         string  `json:"id"`
			LastRunID  *int64  `json:"last_run_id"`
			LastRunURL *string `json:"last_run_url"`
		} `json:"account"`
		Checks []struct {
			Name   string `json:"name"`
			Status string `json:"status"`
		} `json:"checks"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &added); err != nil || added.Account.ID == "" {
		t.Fatalf("add resp id empty err=%v body=%s", err, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"last_run_url"`) {
		t.Fatalf("add resp missing last_run_url: %s", w.Body.String())
	}
	unknown := false
	for _, ch := range added.Checks {
		if ch.Status == "UNKNOWN" {
			unknown = true
		}
	}
	if len(added.Checks) == 0 || !unknown {
		t.Fatalf("add checks should echo UNKNOWN probe items: %s", w.Body.String())
	}
	id := added.Account.ID

	if w := doReq(h, "PATCH", "/api/actions/accounts/"+id, "view", "vpw", `{"enabled":false}`); w.Code != http.StatusForbidden {
		t.Fatalf("viewer PATCH=%d want 403", w.Code)
	}
	w = doReq(h, "POST", "/api/actions/accounts/"+id+"/dispatch-test", "admin", "apw", `{}`)
	if w.Code != http.StatusOK && w.Code != http.StatusAccepted {
		t.Fatalf("dispatch-test=%d body=%s", w.Code, w.Body.String())
	}
	var disp struct {
		DispatchID string `json:"dispatch_id"`
		Status     string `json:"status"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &disp); err != nil || disp.DispatchID == "" {
		t.Fatalf("dispatch-test resp missing dispatch_id err=%v body=%s", err, w.Body.String())
	}
	w = doReq(h, "GET", "/api/actions/dispatches/"+disp.DispatchID, "admin", "apw", "")
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), disp.DispatchID) {
		t.Fatalf("get dispatch=%d body=%s", w.Code, w.Body.String())
	}
	if w := doReq(h, "GET", "/api/actions/dispatches/nope", "admin", "apw", ""); w.Code != http.StatusNotFound {
		t.Fatalf("get unknown dispatch=%d want 404", w.Code)
	}
	if w := doReq(h, "POST", "/api/actions/accounts/nope/dispatch-test", "admin", "apw", `{}`); w.Code != http.StatusNotFound {
		t.Fatalf("dispatch-test unknown account=%d want 404 body=%s", w.Code, w.Body.String())
	}

	// dispatch-test is async: wait for terminal status so inflight
	// drains before DELETE (delete rightly refuses inflight>0).
	for i := 0; i < 200; i++ {
		w = doReq(h, "GET", "/api/actions/dispatches/"+disp.DispatchID, "admin", "apw", "")
		if !strings.Contains(w.Body.String(), `"status":"queued"`) &&
			!strings.Contains(w.Body.String(), `"status":"running"`) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	w = doReq(h, "PATCH", "/api/actions/accounts/"+id, "admin", "apw", `{"enabled":false}`)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"enabled":false`) {
		t.Fatalf("PATCH=%d body=%s", w.Code, w.Body.String())
	}
	if w := doReq(h, "PATCH", "/api/actions/accounts/nope", "admin", "apw", `{"enabled":true}`); w.Code != http.StatusNotFound {
		t.Fatalf("PATCH unknown=%d want 404", w.Code)
	}
	w = doReq(h, "DELETE", "/api/actions/accounts/"+id, "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("DELETE=%d body=%s", w.Code, w.Body.String())
	}
	if w := doReq(h, "DELETE", "/api/actions/accounts/"+id, "admin", "apw", ""); w.Code != http.StatusNotFound {
		t.Fatalf("DELETE again=%d want 404", w.Code)
	}
}
