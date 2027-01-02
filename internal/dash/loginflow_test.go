package dash

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// S1/S4/S6/S7/S8: single paste -> validate -> vault -> inject ref -> canary.
func TestLoginFlowDashAPI(t *testing.T) {
	dir := t.TempDir()
	st, err := NewAdminStore(filepath.Join(dir, "admins.json"), filepath.Join(dir, "audit.jsonl"), "", "")
	if err != nil { t.Fatal(err) }
	if err := st.UpsertUser("admin", "apw", RoleAdmin); err != nil { t.Fatal(err) }

	muse := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"user":{"email":"a@example.com"},"quota_percent":42}`))
	}))
	defer muse.Close()
	var daemonBodies []string
	daemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		daemonBodies = append(daemonBodies, r.Method+" "+r.URL.Path+" "+string(b))
		if r.Header.Get("Authorization") != "Bearer daemon-token" { w.WriteHeader(401); return }
		switch {
		case r.URL.Path == "/accounts" && r.Method == http.MethodPost:
			w.WriteHeader(201); _, _ = w.Write([]byte(`{"account":{"uuid":"x","auth_state":"unknown"}}`))
		case r.URL.Path == "/canary":
			_, _ = w.Write([]byte(`{"ok":true,"auth_state":"online","quota_percent":42,"quota_text":"42%"}`))
		case r.Method == http.MethodDelete:
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			_, _ = w.Write([]byte(`{"accounts":[]}`))
		}
	}))
	defer daemon.Close()
	var vaultSecret, vaultName string
	regPath := filepath.Join(dir, "loginflow-accounts.json")
	c := New(loadRouter(t, ""), Config{AdminStore: st,
		LoginFlowAccountsPath: regPath, LoginFlowDaemonURL: daemon.URL,
		LoginFlowDaemonToken: "daemon-token", LoginFlowMuseOrigin: muse.URL,
		LoginFlowVaultPut: func(ctx context.Context, name, username, secret string, hosts []string) (string, error) {
			vaultName, vaultSecret = name, secret
			return "cred://" + name, nil
		},
		LoginFlowVaultDelete: func(ctx context.Context, name string) error { return nil },
	})
	h := c.Handler("")

	w := doReq(h, "GET", "/api/loginflow/accounts", "admin", "apw", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"accounts":[]`) || strings.Contains(w.Body.String(), "Error") {
		t.Fatalf("empty list=%d %s", w.Code, w.Body.String())
	}
	paste := `[{"name":"sess","value":"SECRET1","domain":".muse.ai"},{"name":"m","value":"SECRET2","domain":".meta.com"}]`
	body, _ := json.Marshal(map[string]any{"provider": "muse", "channel": "paste", "paste": paste})
	w = doReq(h, "POST", "/api/loginflow/accounts", "admin", "apw", string(body))
	if w.Code != 200 {
		t.Fatalf("add=%d %s", w.Code, w.Body.String())
	}
	resp := w.Body.String()
	for _, want := range []string{"a@example.com", `"quota_percent":42`, `"auth_state":"online"`, `"canary":"pass"`, "cred://login/muse/"} {
		if !strings.Contains(resp, want) { t.Fatalf("resp missing %q: %s", want, resp) }
	}
	if strings.Contains(resp, "SECRET") { t.Fatalf("resp leaks cookie: %s", resp) }
	if !strings.Contains(vaultSecret, "SECRET1") || !strings.HasPrefix(vaultName, "login/muse/") {
		t.Fatalf("vault name=%q secret-set=%v", vaultName, vaultSecret != "")
	}
	joined := strings.Join(daemonBodies, "\n")
	if strings.Contains(joined, "SECRET") || !strings.Contains(joined, "cred_ref") || !strings.Contains(joined, "/canary") {
		t.Fatalf("daemon must get ref only + canary: %s", joined)
	}
	raw, err := os.ReadFile(regPath)
	if err != nil || strings.Contains(string(raw), "SECRET") || !strings.Contains(string(raw), "a@example.com") {
		t.Fatalf("registry err=%v raw=%s", err, raw)
	}
	// step error: no meta domain
	body, _ = json.Marshal(map[string]any{"provider": "muse", "paste": `[{"name":"a","value":"v","domain":".example.com"}]`})
	w = doReq(h, "POST", "/api/loginflow/accounts", "admin", "apw", string(body))
	if w.Code != 400 || !strings.Contains(w.Body.String(), `"step":"domain"`) {
		t.Fatalf("domain err=%d %s", w.Code, w.Body.String())
	}
	// delete lifecycle
	var added struct{ Account struct{ ID string `json:"id"` } `json:"account"` }
	w = doReq(h, "GET", "/api/loginflow/accounts", "admin", "apw", "")
	var list struct{ Accounts []struct{ ID string `json:"id"` } `json:"accounts"` }
	_ = json.Unmarshal(w.Body.Bytes(), &list)
	if len(list.Accounts) != 1 { t.Fatalf("list=%s", w.Body.String()) }
	added.Account.ID = list.Accounts[0].ID
	w = doReq(h, "DELETE", "/api/loginflow/accounts/"+added.Account.ID, "admin", "apw", "")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"accounts":[]`) {
		t.Fatalf("delete=%d %s", w.Code, w.Body.String())
	}
}

func TestDashLoginFlowUISection(t *testing.T) {
	markers := []string{
		`data-sec="loginflow"`, `id="navLoginFlow"`, `<section class="view" id="loginflow" hidden>`,
		`登录账号`, `id="lfPaste"`, `登录并添加`, `id="lfAddBtn"`, `id="lfCards"`, `id="lfNotice"`,
		`api/loginflow/accounts`, `尚无登录账号`, `Get cookies.txt LOCALLY`, `bookmarklet`,
		`Google 登录`, `HttpOnly`, `#loginflow .btn{min-height:44px`, `#loginflow .input{min-height:44px`,
		`if(id==='loginflow') loadLoginFlow();`, `loginflow:'登录账号'`, `showLoginFlow`,
		`lfPaste').value=''`, `canary`,
	}
	for _, want := range markers {
		if !strings.Contains(Page, want) { t.Errorf("Page missing %q", want) }
	}
}
