package dash

// Mutation-strengthening tests for internal/dash/actions.go (PR#4 e138a0af).
// change_kind=api/ui; test-writing.md read. Existing Then unchanged; these
// only add assertions. Target placement: internal/dash/actions_mutation_zq_test.go

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/actionsdispatch"
)

type zqActEnv struct {
	h    http.Handler
	c    *Collector
	path string
	dir  string
}

func zqActSetup(t *testing.T, tweak func(*Config)) *zqActEnv {
	t.Helper()
	t.Setenv(DashPasswordEnv, "") // isolate from any ambient dash password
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
	path := filepath.Join(dir, "actions-accounts.json")
	cfg := Config{
		AdminStore:          st,
		ActionsAccountsPath: path,
		ActionsTokenResolver: func(ctx context.Context, ref, repo, branch string) (string, error) {
			return "zq-token-value", nil
		},
	}
	if tweak != nil {
		tweak(&cfg)
	}
	c := &Collector{cfg: cfg}
	return &zqActEnv{h: c.Handler(""), c: c, path: path, dir: dir}
}

func zqActReq(h http.Handler, method, path, user, pass, body string) *httptest.ResponseRecorder {
	return zqActReqCSRF(h, method, path, user, pass, body, true)
}

func zqActReqCSRF(h http.Handler, method, path, user, pass, body string, csrf bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if user != "" {
		req.SetBasicAuth(user, pass)
	}
	if method != http.MethodGet {
		if csrf {
			req.Header.Set("X-Bridge-Dash", "1")
		}
		req.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func zqActJSON(t *testing.T, w *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
		t.Fatalf("body not JSON object: %v body=%s", err, w.Body.String())
	}
	return m
}

func zqActKeys(t *testing.T, m map[string]any, want ...string) {
	t.Helper()
	got := make([]string, 0, len(m))
	for k := range m {
		got = append(got, k)
	}
	sort.Strings(got)
	sort.Strings(want)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("keys=%v want %v body=%v", got, want, m)
	}
}

func zqActWantErr(t *testing.T, w *httptest.ResponseRecorder, code int, substr string) map[string]any {
	t.Helper()
	if w.Code != code {
		t.Fatalf("code=%d want %d body=%s", w.Code, code, w.Body.String())
	}
	m := zqActJSON(t, w)
	zqActKeys(t, m, "error", "ok")
	if m["ok"] != false {
		t.Fatalf("ok=%v want false body=%s", m["ok"], w.Body.String())
	}
	errStr, _ := m["error"].(string)
	if !strings.Contains(errStr, substr) {
		t.Fatalf("error=%q want containing %q", errStr, substr)
	}
	return m
}

type zqActAccount struct {
	ID          string  `json:"id"`
	Name        string  `json:"name"`
	Owner       string  `json:"owner"`
	Repo        string  `json:"repo"`
	AgentBranch string  `json:"agent_branch"`
	TokenRef    string  `json:"token_ref"`
	Concurrency int     `json:"concurrency"`
	Enabled     bool    `json:"enabled"`
	Health      string  `json:"health"`
	Inflight    int     `json:"inflight"`
	LastRunID   *int64  `json:"last_run_id"`
	LastRunURL  *string `json:"last_run_url"`
	LastVerdict *string `json:"last_verdict"`
	LastFailAt  *string `json:"last_fail_at"`
	CreatedAt   string  `json:"created_at"`
	UpdatedAt   string  `json:"updated_at"`
}

func zqActDecodeAccount(t *testing.T, v any) zqActAccount {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var a zqActAccount
	if err := json.Unmarshal(raw, &a); err != nil {
		t.Fatalf("account decode: %v raw=%s", err, raw)
	}
	return a
}

func zqActAccounts(t *testing.T, m map[string]any) []zqActAccount {
	t.Helper()
	raw, err := json.Marshal(m["accounts"])
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) == "null" {
		t.Fatalf("accounts must be [] not null: %v", m)
	}
	var list []zqActAccount
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("accounts decode: %v raw=%s", err, raw)
	}
	return list
}

func zqActList(t *testing.T, env *zqActEnv) []zqActAccount {
	t.Helper()
	w := zqActReq(env.h, http.MethodGet, "/api/actions/accounts", "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list code=%d body=%s", w.Code, w.Body.String())
	}
	return zqActAccounts(t, zqActJSON(t, w))
}

func zqActBody(t *testing.T, fields map[string]any) string {
	t.Helper()
	raw, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func zqActValidFields() map[string]any {
	return map[string]any{
		"name": "cozzy1141", "owner": "cozzy1141", "repo": "helloworld-1",
		"agent_branch": "feature-agent-test", "token_ref": "cred://github/cozzy1141",
		"concurrency": 0, "enabled": true,
	}
}

func zqActAddOK(t *testing.T, env *zqActEnv, fields map[string]any) (zqActAccount, map[string]any) {
	t.Helper()
	w := zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", zqActBody(t, fields))
	if w.Code != http.StatusOK {
		t.Fatalf("add code=%d body=%s", w.Code, w.Body.String())
	}
	m := zqActJSON(t, w)
	if m["ok"] != true {
		t.Fatalf("add ok=%v body=%s", m["ok"], w.Body.String())
	}
	return zqActDecodeAccount(t, m["account"]), m
}

func zqActIsHex(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return false
		}
	}
	return true
}

// S3 error + S2 boundary: disabled feature (empty/whitespace path) and
// unknown routes/methods are exact 404s, never fall through to the SPA.
func TestZQActionsDisabledAndUnknownRoutes(t *testing.T) {
	for _, path := range []string{"", "   ", "\t\n"} {
		env := zqActSetup(t, func(cfg *Config) { cfg.ActionsAccountsPath = path })
		if env.c.actionsEnabled() {
			t.Fatalf("path %q: actionsEnabled=true want false", path)
		}
		zqActWantErr(t, zqActReq(env.h, http.MethodGet, "/api/actions/accounts", "admin", "apw", ""),
			http.StatusNotFound, "actions accounts disabled")
		zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", `{}`),
			http.StatusNotFound, "actions accounts disabled")
		// Disabled check precedes routing: even an unknown route reports disabled.
		zqActWantErr(t, zqActReq(env.h, http.MethodGet, "/api/actions/bogus", "admin", "apw", ""),
			http.StatusNotFound, "actions accounts disabled")
	}

	env := zqActSetup(t, nil)
	if !env.c.actionsEnabled() {
		t.Fatal("actionsEnabled=false want true")
	}
	unknown := []struct{ method, path string }{
		{http.MethodPut, "/api/actions/accounts"},
		{http.MethodGet, "/api/actions/accounts/abc123"},
		{http.MethodDelete, "/api/actions/accounts"},
		{http.MethodPatch, "/api/actions/accounts"},
		{http.MethodPost, "/api/actions/dispatches/abc123"},
		{http.MethodGet, "/api/actions/accounts/abc123/dispatch-test"},
		{http.MethodDelete, "/api/actions/accounts/abc123/dispatch-test"},
		{http.MethodPost, "/api/actions/accounts/abc123/unknown"},
		{http.MethodGet, "/api/actions/unknown"},
		{http.MethodGet, "/api/actions/accounts/abc123/extra/deep"},
	}
	for _, tc := range unknown {
		w := zqActReq(env.h, tc.method, tc.path, "admin", "apw", `{}`)
		m := zqActWantErr(t, w, http.StatusNotFound, "unknown actions route")
		if m["error"] != "unknown actions route" {
			t.Fatalf("%s %s error=%v want exact unknown route", tc.method, tc.path, m["error"])
		}
	}
	// Reverse-proxy prefix and trailing slash still route to the list.
	for _, path := range []string{"/api/actions/accounts", "/api/actions/accounts/", "/dash/api/actions/accounts"} {
		w := zqActReq(env.h, http.MethodGet, path, "admin", "apw", "")
		if w.Code != http.StatusOK {
			t.Fatalf("GET %s code=%d body=%s", path, w.Code, w.Body.String())
		}
	}
}

// S1 happy + S3 error: list shape, role gate, auth gate, corrupt store.
func TestZQActionsListAuthEmptyAndCorrupt(t *testing.T) {
	env := zqActSetup(t, nil)
	w := zqActReq(env.h, http.MethodGet, "/api/actions/accounts", "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("list code=%d body=%s", w.Code, w.Body.String())
	}
	m := zqActJSON(t, w)
	zqActKeys(t, m, "accounts", "enabled", "ok")
	if m["ok"] != true || m["enabled"] != true {
		t.Fatalf("list ok/enabled=%v/%v want true/true", m["ok"], m["enabled"])
	}
	if list := zqActAccounts(t, m); len(list) != 0 {
		t.Fatalf("empty list len=%d want 0", len(list))
	}

	// Viewer is forbidden from even listing; exact error, no account data.
	w = zqActReq(env.h, http.MethodGet, "/api/actions/accounts", "view", "vpw", "")
	m = zqActWantErr(t, w, http.StatusForbidden, "需要管理员权限")
	if m["error"] != "需要管理员权限" {
		t.Fatalf("viewer error=%v", m["error"])
	}
	// Unauthenticated / wrong password never reach the handler.
	if w := zqActReq(env.h, http.MethodGet, "/api/actions/accounts", "", "", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauth list code=%d want 401 body=%s", w.Code, w.Body.String())
	}
	if w := zqActReq(env.h, http.MethodGet, "/api/actions/accounts", "admin", "wrong", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("wrong-pass list code=%d want 401", w.Code)
	}
	if w := zqActReq(env.h, http.MethodGet, "/api/actions/accounts", "view", "apw", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("viewer with admin pass code=%d want 401", w.Code)
	}

	// Corrupt accounts file: list is 500, writes map the store error to 502.
	if err := os.WriteFile(env.path, []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	zqActWantErr(t, zqActReq(env.h, http.MethodGet, "/api/actions/accounts", "admin", "apw", ""),
		http.StatusInternalServerError, "corrupt accounts file")
	zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", zqActBody(t, zqActValidFields())),
		http.StatusBadGateway, "corrupt accounts file")
	zqActWantErr(t, zqActReq(env.h, http.MethodPatch, "/api/actions/accounts/abc", "admin", "apw", `{"enabled":false}`),
		http.StatusBadGateway, "corrupt accounts file")
	zqActWantErr(t, zqActReq(env.h, http.MethodDelete, "/api/actions/accounts/abc", "admin", "apw", ""),
		http.StatusBadGateway, "corrupt accounts file")
}

// S2 boundary + S3 error: every add validation branch is a 400 with no
// side effect; minimal valid values are accepted.
func TestZQActionsAddValidationMatrix(t *testing.T) {
	cases := []struct {
		name   string
		mutate func(map[string]any)
		substr string
	}{
		{"empty name", func(f map[string]any) { f["name"] = "" }, "name/owner/repo format"},
		{"name leading dash", func(f map[string]any) { f["name"] = "-bad" }, "name/owner/repo format"},
		{"name space", func(f map[string]any) { f["name"] = "a b" }, "name/owner/repo format"},
		{"empty owner", func(f map[string]any) { f["owner"] = "" }, "name/owner/repo format"},
		{"owner slash", func(f map[string]any) { f["owner"] = "bad/owner" }, "name/owner/repo format"},
		{"empty repo", func(f map[string]any) { f["repo"] = "" }, "name/owner/repo format"},
		{"repo space", func(f map[string]any) { f["repo"] = "bad repo" }, "name/owner/repo format"},
		{"empty branch", func(f map[string]any) { f["agent_branch"] = "" }, "agent_branch required"},
		{"branch space", func(f map[string]any) { f["agent_branch"] = "a b" }, "agent_branch required"},
		{"branch tab", func(f map[string]any) { f["agent_branch"] = "a\tb" }, "agent_branch required"},
		{"empty token ref", func(f map[string]any) { f["token_ref"] = "" }, "token_ref must be cred://"},
		{"plain token", func(f map[string]any) { f["token_ref"] = "ghp_plain" }, "token_ref must be cred://"},
		{"bare cred scheme", func(f map[string]any) { f["token_ref"] = "cred://" }, "token_ref must be cred://"},
		{"token ref space", func(f map[string]any) { f["token_ref"] = "cred://a b" }, "token_ref must be cred://"},
		{"negative concurrency", func(f map[string]any) { f["concurrency"] = -1 }, "concurrency must be >= 0"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := zqActSetup(t, nil)
			fields := zqActValidFields()
			tc.mutate(fields)
			zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", zqActBody(t, fields)),
				http.StatusBadRequest, tc.substr)
			if list := zqActList(t, env); len(list) != 0 {
				t.Fatalf("rejected add left %d accounts, want 0", len(list))
			}
		})
	}

	env := zqActSetup(t, nil)
	// Malformed JSON, empty body and fractional concurrency are bad-json 400s.
	for _, body := range []string{"not json", "", `{"concurrency":1.5}`, `{"enabled":"yes"}`} {
		m := zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", body),
			http.StatusBadRequest, "bad json")
		if m["error"] != "bad json" {
			t.Fatalf("body %q error=%v want exact bad json", body, m["error"])
		}
	}
	// Viewer add and missing-CSRF add are 403 with no side effect.
	zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "view", "vpw", zqActBody(t, zqActValidFields())),
		http.StatusForbidden, "需要管理员权限")
	w := zqActReqCSRF(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", zqActBody(t, zqActValidFields()), false)
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "X-Bridge-Dash") {
		t.Fatalf("no-CSRF add code=%d body=%s want 403 CSRF", w.Code, w.Body.String())
	}
	if list := zqActList(t, env); len(list) != 0 {
		t.Fatalf("forbidden adds left %d accounts", len(list))
	}
	// Minimal boundary values pass: 1-char name/owner/repo/branch, cred://x.
	acct, _ := zqActAddOK(t, env, map[string]any{
		"name": "a", "owner": "a", "repo": "b", "agent_branch": "x",
		"token_ref": "cred://x", "concurrency": 0, "enabled": true,
	})
	if acct.Name != "a" || acct.TokenRef != "cred://x" {
		t.Fatalf("boundary account=%+v", acct)
	}
}

// S1 happy: add defaults vs explicit values, exact response/checks shape,
// duplicate key is exactly (owner,repo,branch).
func TestZQActionsAddDefaultsChecksAndDuplicateKey(t *testing.T) {
	env := zqActSetup(t, nil)
	fields := zqActValidFields()
	delete(fields, "concurrency")
	delete(fields, "enabled")
	acct, m := zqActAddOK(t, env, fields)
	zqActKeys(t, m, "account", "accounts", "checks", "ok")
	if acct.Concurrency != 0 || !acct.Enabled {
		t.Fatalf("defaults concurrency=%d enabled=%v want 0/true", acct.Concurrency, acct.Enabled)
	}
	if acct.Health != "UNKNOWN" || acct.Inflight != 0 || acct.LastRunID != nil || acct.LastRunURL != nil || acct.LastVerdict != nil {
		t.Fatalf("fresh account projection=%+v want UNKNOWN/0/nil lasts", acct)
	}
	if len(acct.ID) != 16 || !zqActIsHex(acct.ID) {
		t.Fatalf("id=%q want 16 hex chars", acct.ID)
	}
	if acct.CreatedAt == "" || acct.CreatedAt != acct.UpdatedAt {
		t.Fatalf("created=%q updated=%q want equal non-empty", acct.CreatedAt, acct.UpdatedAt)
	}
	if list := zqActAccounts(t, m); len(list) != 1 || list[0].ID != acct.ID {
		t.Fatalf("add response accounts=%+v want the new account", list)
	}
	checksRaw, _ := json.Marshal(m["checks"])
	var checks []map[string]any
	if err := json.Unmarshal(checksRaw, &checks); err != nil || len(checks) != 4 {
		t.Fatalf("checks=%s err=%v want 4 entries", checksRaw, err)
	}
	wantChecks := []struct {
		name, status string
		ok           bool
	}{
		{"token_ref_format", "ok", true},
		{"branch_remote", "UNKNOWN", false},
		{"workflow_remote", "UNKNOWN", false},
		{"ref_usable", "UNKNOWN", false},
	}
	for i, want := range wantChecks {
		if checks[i]["name"] != want.name || checks[i]["status"] != want.status || checks[i]["ok"] != want.ok {
			t.Fatalf("check[%d]=%v want %s/%s/%v", i, checks[i], want.name, want.status, want.ok)
		}
		if want.status == "UNKNOWN" {
			if detail, _ := checks[i]["detail"].(string); detail == "" {
				t.Fatalf("check[%d] UNKNOWN without detail: %v", i, checks[i])
			}
		}
	}

	// Same (owner,repo,branch) with different name/token is still duplicate.
	dup := zqActValidFields()
	dup["name"] = "other-name"
	dup["token_ref"] = "cred://github/other"
	zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", zqActBody(t, dup)),
		http.StatusConflict, "duplicate account")
	// Differing in any one key component is not duplicate.
	otherBranch := zqActValidFields()
	otherBranch["agent_branch"] = "feature-other"
	otherBranch["enabled"] = false
	otherBranch["concurrency"] = 3
	second, _ := zqActAddOK(t, env, otherBranch)
	if second.Enabled || second.Concurrency != 3 {
		t.Fatalf("explicit enabled/concurrency=%v/%d want false/3", second.Enabled, second.Concurrency)
	}
	otherRepo := zqActValidFields()
	otherRepo["repo"] = "other-repo"
	zqActAddOK(t, env, otherRepo)
	otherOwner := zqActValidFields()
	otherOwner["owner"] = "other-owner"
	zqActAddOK(t, env, otherOwner)
	if list := zqActList(t, env); len(list) != 4 {
		t.Fatalf("list len=%d want 4", len(list))
	}
	// Token value from the resolver never appears in any response or file.
	raw, err := os.ReadFile(env.path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "zq-token-value") {
		t.Fatalf("accounts file leaks token value: %s", raw)
	}
	if info, err := os.Stat(env.path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("accounts file perm=%v err=%v want 0600", info.Mode().Perm(), err)
	}
}

// S1 happy + S2 boundary: PATCH applies only present fields, explicit
// zero/false count as present, owner/repo are immutable, toggle both ways.
func TestZQActionsPatchSemantics(t *testing.T) {
	env := zqActSetup(t, nil)
	fields := zqActValidFields()
	fields["concurrency"] = 5
	acct, _ := zqActAddOK(t, env, fields)
	patch := func(body string) (zqActAccount, map[string]any) {
		t.Helper()
		w := zqActReq(env.h, http.MethodPatch, "/api/actions/accounts/"+acct.ID, "admin", "apw", body)
		if w.Code != http.StatusOK {
			t.Fatalf("PATCH %s code=%d body=%s", body, w.Code, w.Body.String())
		}
		m := zqActJSON(t, w)
		zqActKeys(t, m, "account", "accounts", "ok")
		return zqActDecodeAccount(t, m["account"]), m
	}

	// Empty patch preserves everything.
	got, _ := patch(`{}`)
	if got.Name != acct.Name || got.AgentBranch != acct.AgentBranch || got.TokenRef != acct.TokenRef ||
		got.Concurrency != 5 || !got.Enabled || got.Owner != acct.Owner || got.Repo != acct.Repo {
		t.Fatalf("empty patch changed account: %+v want %+v", got, acct)
	}
	// Explicit concurrency 0 is applied (pointer present), not treated as absent.
	got, _ = patch(`{"concurrency":0}`)
	if got.Concurrency != 0 {
		t.Fatalf("explicit concurrency 0 -> %d", got.Concurrency)
	}
	// Toggle off then on; other fields survive each toggle.
	got, _ = patch(`{"enabled":false}`)
	if got.Enabled || got.Concurrency != 0 || got.Name != acct.Name {
		t.Fatalf("toggle off=%+v", got)
	}
	got, _ = patch(`{"enabled":true}`)
	if !got.Enabled {
		t.Fatalf("toggle on=%+v", got)
	}
	// All mutable fields together; owner/repo in body are ignored, empty
	// strings mean absent.
	got, m := patch(`{"name":"renamed","agent_branch":"feature-new","token_ref":"cred://github/new","concurrency":7,"owner":"evil","repo":"evil"}`)
	if got.Name != "renamed" || got.AgentBranch != "feature-new" || got.TokenRef != "cred://github/new" ||
		got.Concurrency != 7 || got.Owner != acct.Owner || got.Repo != acct.Repo || got.ID != acct.ID {
		t.Fatalf("full patch=%+v", got)
	}
	if got.CreatedAt != acct.CreatedAt {
		t.Fatalf("created_at changed %q -> %q", acct.CreatedAt, got.CreatedAt)
	}
	created, err1 := time.Parse(time.RFC3339Nano, got.CreatedAt)
	updated, err2 := time.Parse(time.RFC3339Nano, got.UpdatedAt)
	if err1 != nil || err2 != nil || updated.Before(created) {
		t.Fatalf("created=%q updated=%q parse errs %v/%v", got.CreatedAt, got.UpdatedAt, err1, err2)
	}
	if list := zqActAccounts(t, m); len(list) != 1 || list[0].Name != "renamed" || list[0].Concurrency != 7 {
		t.Fatalf("patch response list=%+v", list)
	}
	got, _ = patch(`{"name":"","agent_branch":"","token_ref":""}`)
	if got.Name != "renamed" || got.AgentBranch != "feature-new" || got.TokenRef != "cred://github/new" {
		t.Fatalf("empty-string patch overwrote fields: %+v", got)
	}
	// Persisted state matches the last response (fresh read from disk list).
	if list := zqActList(t, env); len(list) != 1 || list[0].Name != "renamed" || !list[0].Enabled {
		t.Fatalf("persisted list=%+v", list)
	}
}

// S3 error: PATCH error codes and no-side-effect guarantees.
func TestZQActionsPatchErrors(t *testing.T) {
	env := zqActSetup(t, nil)
	first, _ := zqActAddOK(t, env, zqActValidFields())
	secondFields := zqActValidFields()
	secondFields["agent_branch"] = "feature-second"
	second, _ := zqActAddOK(t, env, secondFields)

	zqActWantErr(t, zqActReq(env.h, http.MethodPatch, "/api/actions/accounts/"+first.ID, "view", "vpw", `{"enabled":false}`),
		http.StatusForbidden, "需要管理员权限")
	if w := zqActReqCSRF(env.h, http.MethodPatch, "/api/actions/accounts/"+first.ID, "admin", "apw", `{"enabled":false}`, false); w.Code != http.StatusForbidden {
		t.Fatalf("no-CSRF patch code=%d want 403", w.Code)
	}
	for _, body := range []string{"not json", ""} {
		m := zqActWantErr(t, zqActReq(env.h, http.MethodPatch, "/api/actions/accounts/"+first.ID, "admin", "apw", body),
			http.StatusBadRequest, "bad json")
		if m["error"] != "bad json" {
			t.Fatalf("patch body %q error=%v", body, m["error"])
		}
	}
	m := zqActWantErr(t, zqActReq(env.h, http.MethodPatch, "/api/actions/accounts/no-such-id", "admin", "apw", `{"enabled":true}`),
		http.StatusNotFound, "account not found")
	if !strings.Contains(m["error"].(string), "account not found") {
		t.Fatalf("patch unknown error=%v", m["error"])
	}
	invalid := []struct{ body, substr string }{
		{`{"token_ref":"plain"}`, "token_ref must be cred://"},
		{`{"token_ref":"cred://"}`, "token_ref must be cred://"},
		{`{"concurrency":-2}`, "concurrency must be >= 0"},
		{`{"name":"-bad"}`, "name/owner/repo format"},
		{`{"agent_branch":"a b"}`, "agent_branch required"},
	}
	for _, tc := range invalid {
		zqActWantErr(t, zqActReq(env.h, http.MethodPatch, "/api/actions/accounts/"+first.ID, "admin", "apw", tc.body),
			http.StatusBadRequest, tc.substr)
	}
	// Patching second onto first's branch collides; patching to its own
	// current branch or renaming only does not (self excluded).
	zqActWantErr(t, zqActReq(env.h, http.MethodPatch, "/api/actions/accounts/"+second.ID, "admin", "apw",
		`{"agent_branch":"feature-agent-test"}`), http.StatusConflict, "duplicate account")
	w := zqActReq(env.h, http.MethodPatch, "/api/actions/accounts/"+second.ID, "admin", "apw",
		`{"agent_branch":"feature-second","name":"second-renamed"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("self patch code=%d body=%s", w.Code, w.Body.String())
	}
	list := zqActList(t, env)
	if len(list) != 2 || !list[0].Enabled || list[0].Name != first.Name || list[1].AgentBranch != "feature-second" {
		t.Fatalf("failed patches mutated state: %+v", list)
	}
}

// S1/S3/S5: DELETE removes exactly the target, second delete is 404,
// inflight accounts are refused, legacy op delete behaves the same.
func TestZQActionsDeleteSemantics(t *testing.T) {
	env := zqActSetup(t, nil)
	var ids []string
	for _, branch := range []string{"feature-a", "feature-b", "feature-c"} {
		fields := zqActValidFields()
		fields["agent_branch"] = branch
		acct, _ := zqActAddOK(t, env, fields)
		ids = append(ids, acct.ID)
	}
	// Viewer / no-CSRF / unknown deletes change nothing.
	zqActWantErr(t, zqActReq(env.h, http.MethodDelete, "/api/actions/accounts/"+ids[1], "view", "vpw", ""),
		http.StatusForbidden, "需要管理员权限")
	if w := zqActReqCSRF(env.h, http.MethodDelete, "/api/actions/accounts/"+ids[1], "admin", "apw", "", false); w.Code != http.StatusForbidden {
		t.Fatalf("no-CSRF delete code=%d want 403", w.Code)
	}
	zqActWantErr(t, zqActReq(env.h, http.MethodDelete, "/api/actions/accounts/no-such-id", "admin", "apw", ""),
		http.StatusNotFound, "account not found")
	if list := zqActList(t, env); len(list) != 3 {
		t.Fatalf("failed deletes changed list len=%d", len(list))
	}

	// Delete the middle account: response lists the survivors in order.
	w := zqActReq(env.h, http.MethodDelete, "/api/actions/accounts/"+ids[1], "admin", "apw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("delete code=%d body=%s", w.Code, w.Body.String())
	}
	m := zqActJSON(t, w)
	zqActKeys(t, m, "accounts", "ok")
	survivors := zqActAccounts(t, m)
	if len(survivors) != 2 || survivors[0].ID != ids[0] || survivors[1].ID != ids[2] {
		t.Fatalf("survivors=%+v want [%s %s]", survivors, ids[0], ids[2])
	}
	// Second delete of the same id is 404, not another 200.
	m = zqActWantErr(t, zqActReq(env.h, http.MethodDelete, "/api/actions/accounts/"+ids[1], "admin", "apw", ""),
		http.StatusNotFound, "account not found")
	if !strings.Contains(m["error"].(string), "account not found") {
		t.Fatalf("second delete error=%v", m["error"])
	}
	// Legacy op=delete: unknown 404, known 200, repeat 404.
	zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw",
		`{"op":"delete","id":"no-such-id"}`), http.StatusNotFound, "account not found")
	w = zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw",
		fmt.Sprintf(`{"op":"delete","id":%q}`, ids[0]))
	if w.Code != http.StatusOK {
		t.Fatalf("legacy delete code=%d body=%s", w.Code, w.Body.String())
	}
	zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw",
		fmt.Sprintf(`{"op":"delete","id":%q}`, ids[0])), http.StatusNotFound, "account not found")
	if list := zqActList(t, env); len(list) != 1 || list[0].ID != ids[2] {
		t.Fatalf("final list=%+v want only %s", list, ids[2])
	}
	// Re-adding a deleted triple succeeds with a fresh id (no tombstone).
	fields := zqActValidFields()
	fields["agent_branch"] = "feature-a"
	readded, _ := zqActAddOK(t, env, fields)
	if readded.ID == ids[0] || readded.ID == "" {
		t.Fatalf("re-added id=%q want fresh id != %q", readded.ID, ids[0])
	}

	// Inflight account cannot be deleted (400) and remains listed.
	seed := `{"accounts":[{"id":"seed1","name":"seed","owner":"seed","repo":"r","agent_branch":"b",` +
		`"token_ref":"cred://github/seed","concurrency":0,"enabled":true,"health":"ok","inflight":2,` +
		`"last_run_id":null,"last_run_url":null,"last_verdict":null,` +
		`"created_at":"2027-01-01T00:00:00Z","updated_at":"2027-01-01T00:00:00Z"}]}`
	if err := os.WriteFile(env.path, []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}
	zqActWantErr(t, zqActReq(env.h, http.MethodDelete, "/api/actions/accounts/seed1", "admin", "apw", ""),
		http.StatusBadRequest, "account has 2 inflight runs")
	if list := zqActList(t, env); len(list) != 1 || list[0].Inflight != 2 {
		t.Fatalf("inflight account after refused delete=%+v", list)
	}
}

// S5 regression: legacy POST op= form error codes and toggle/update paths.
func TestZQActionsLegacyOps(t *testing.T) {
	env := zqActSetup(t, nil)
	acct, _ := zqActAddOK(t, env, zqActValidFields())
	post := func(body string) *httptest.ResponseRecorder {
		return zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", body)
	}
	// Unknown ops (case-sensitive) are exact 400s.
	for _, op := range []string{"bogus", "Add", "ADD", "remove"} {
		m := zqActWantErr(t, post(fmt.Sprintf(`{"op":%q}`, op)), http.StatusBadRequest, "unknown op")
		if m["error"] != fmt.Sprintf("unknown op %q", op) {
			t.Fatalf("op %q error=%v", op, m["error"])
		}
	}
	// Toggle off/on via legacy op; toggle without enabled leaves state.
	w := post(fmt.Sprintf(`{"op":"toggle","id":%q,"enabled":false}`, acct.ID))
	if w.Code != http.StatusOK || zqActDecodeAccount(t, zqActJSON(t, w)["account"]).Enabled {
		t.Fatalf("legacy toggle off code=%d body=%s", w.Code, w.Body.String())
	}
	w = post(fmt.Sprintf(`{"op":"toggle","id":%q}`, acct.ID))
	if w.Code != http.StatusOK || zqActDecodeAccount(t, zqActJSON(t, w)["account"]).Enabled {
		t.Fatalf("legacy toggle without enabled changed state: %s", w.Body.String())
	}
	w = post(fmt.Sprintf(`{"op":"toggle","id":%q,"enabled":true}`, acct.ID))
	if w.Code != http.StatusOK || !zqActDecodeAccount(t, zqActJSON(t, w)["account"]).Enabled {
		t.Fatalf("legacy toggle on code=%d body=%s", w.Code, w.Body.String())
	}
	// Update via legacy op applies mutable fields.
	w = post(fmt.Sprintf(`{"op":"update","id":%q,"name":"legacy-renamed","concurrency":9}`, acct.ID))
	got := zqActDecodeAccount(t, zqActJSON(t, w)["account"])
	if w.Code != http.StatusOK || got.Name != "legacy-renamed" || got.Concurrency != 9 {
		t.Fatalf("legacy update code=%d account=%+v", w.Code, got)
	}
	// Unknown id / invalid patch / viewer through legacy form.
	zqActWantErr(t, post(`{"op":"update","id":"nope","enabled":true}`), http.StatusNotFound, "account not found")
	zqActWantErr(t, post(`{"op":"toggle","id":"nope","enabled":true}`), http.StatusNotFound, "account not found")
	zqActWantErr(t, post(fmt.Sprintf(`{"op":"update","id":%q,"token_ref":"plain"}`, acct.ID)),
		http.StatusBadRequest, "token_ref must be cred://")
	zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "view", "vpw",
		fmt.Sprintf(`{"op":"toggle","id":%q,"enabled":false}`, acct.ID)), http.StatusForbidden, "需要管理员权限")
	if list := zqActList(t, env); len(list) != 1 || !list[0].Enabled || list[0].Name != "legacy-renamed" {
		t.Fatalf("legacy failures mutated state: %+v", list)
	}
}

// zqFakeGitHub implements contents GET/PUT, runs, artifacts and envelope
// download for dispatch tests, recording the push for exact assertions.
type zqFakeGitHub struct {
	srv       *httptest.Server
	mu        sync.Mutex
	taskID    string
	verdict   string
	putStatus int
	puts      int
	branch    string
	content   string
	message   string
	auth      string
	runsQuery string
}

func zqNewFakeGitHub(t *testing.T, taskID, verdict string) *zqFakeGitHub {
	t.Helper()
	f := &zqFakeGitHub{taskID: taskID, verdict: verdict}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.auth = r.Header.Get("Authorization")
		putStatus, task, verd := f.putStatus, f.taskID, f.verdict
		f.mu.Unlock()
		p := r.URL.Path
		switch {
		case r.Method == http.MethodGet && strings.Contains(p, "/contents/tasks/"):
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"message":"not found"}`)
		case r.Method == http.MethodPut && strings.Contains(p, "/contents/tasks/"):
			var body struct {
				Message string `json:"message"`
				Content string `json:"content"`
				Branch  string `json:"branch"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			decoded, _ := base64.StdEncoding.DecodeString(body.Content)
			f.mu.Lock()
			f.puts++
			f.branch, f.content, f.message = body.Branch, string(decoded), body.Message
			f.mu.Unlock()
			if putStatus != 0 {
				w.WriteHeader(putStatus)
				fmt.Fprint(w, `{"message":"bad credentials"}`)
				return
			}
			w.WriteHeader(http.StatusCreated)
			fmt.Fprint(w, `{"commit":{"sha":"zqhead123"}}`)
		case strings.Contains(p, "/actions/runs") && !strings.HasSuffix(p, "/artifacts"):
			f.mu.Lock()
			f.runsQuery = r.URL.RawQuery
			f.mu.Unlock()
			fmt.Fprint(w, `{"workflow_runs":[{"id":777,"status":"completed","conclusion":"success","head_sha":"zqhead123","html_url":"https://example.invalid/runs/777"}]}`)
		case strings.HasSuffix(p, "/artifacts"):
			fmt.Fprintf(w, `{"artifacts":[{"id":7,"name":"envelope","archive_download_url":"http://%s/dl/7"}]}`, r.Host)
		case p == "/dl/7":
			var buf bytes.Buffer
			zw := zip.NewWriter(&buf)
			fw, _ := zw.Create("envelope.json")
			fmt.Fprintf(fw, `{"task_id":%q,"verdict":%q}`, task, verd)
			_ = zw.Close()
			w.Header().Set("Content-Type", "application/zip")
			_, _ = w.Write(buf.Bytes())
		default:
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"message":"not found"}`)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *zqFakeGitHub) snapshot() (puts int, branch, content, message, auth, runsQuery string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.puts, f.branch, f.content, f.message, f.auth, f.runsQuery
}

func zqActPollDispatch(t *testing.T, env *zqActEnv, dispatchID string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		w := zqActReq(env.h, http.MethodGet, "/api/actions/dispatches/"+dispatchID, "admin", "apw", "")
		if w.Code != http.StatusOK {
			t.Fatalf("poll dispatch code=%d body=%s", w.Code, w.Body.String())
		}
		m := zqActJSON(t, w)
		switch m["status"] {
		case "done", "blocked", "unverified", "failed":
			return m
		case "queued", "running":
		default:
			t.Fatalf("dispatch status=%v want queued/running/terminal", m["status"])
		}
		if time.Now().After(deadline) {
			t.Fatalf("dispatch %s never terminal, last=%v", dispatchID, m)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// S1 happy + S4 wiring: dispatch-test is 202-queued immediately, then the
// poll endpoint reports the exact terminal record and account projection.
func TestZQActionsDispatchTestSuccessExact(t *testing.T) {
	gh := zqNewFakeGitHub(t, "actions-canary", "done")
	env := zqActSetup(t, func(cfg *Config) { cfg.ActionsGitHubBaseURL = gh.srv.URL })
	acct, _ := zqActAddOK(t, env, zqActValidFields())

	zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts/"+acct.ID+"/dispatch-test", "view", "vpw", `{}`),
		http.StatusForbidden, "需要管理员权限")
	if w := zqActReqCSRF(env.h, http.MethodPost, "/api/actions/accounts/"+acct.ID+"/dispatch-test", "admin", "apw", `{}`, false); w.Code != http.StatusForbidden {
		t.Fatalf("no-CSRF dispatch-test code=%d want 403", w.Code)
	}
	m := zqActWantErr(t, zqActReq(env.h, http.MethodPost, "/api/actions/accounts/nope/dispatch-test", "admin", "apw", `{}`),
		http.StatusNotFound, "account not found")
	if m["error"] != "account not found" {
		t.Fatalf("dispatch-test unknown error=%v", m["error"])
	}

	w := zqActReq(env.h, http.MethodPost, "/api/actions/accounts/"+acct.ID+"/dispatch-test", "admin", "apw", `{}`)
	if w.Code != http.StatusAccepted {
		t.Fatalf("dispatch-test code=%d want 202 body=%s", w.Code, w.Body.String())
	}
	m = zqActJSON(t, w)
	zqActKeys(t, m, "account_id", "dispatch_id", "ok", "status")
	if m["ok"] != true || m["status"] != "queued" || m["account_id"] != acct.ID {
		t.Fatalf("dispatch-test response=%v", m)
	}
	dispatchID, _ := m["dispatch_id"].(string)
	if !strings.HasPrefix(dispatchID, "actions-canary-") || len(dispatchID) != len("actions-canary-")+8 ||
		!zqActIsHex(strings.TrimPrefix(dispatchID, "actions-canary-")) {
		t.Fatalf("dispatch_id=%q want actions-canary-<8 hex>", dispatchID)
	}

	// Viewer cannot poll; unknown dispatch is exact 404.
	zqActWantErr(t, zqActReq(env.h, http.MethodGet, "/api/actions/dispatches/"+dispatchID, "view", "vpw", ""),
		http.StatusForbidden, "需要管理员权限")
	m = zqActWantErr(t, zqActReq(env.h, http.MethodGet, "/api/actions/dispatches/nope", "admin", "apw", ""),
		http.StatusNotFound, "dispatch not found")
	if m["error"] != "dispatch not found" {
		t.Fatalf("unknown dispatch error=%v", m["error"])
	}

	final := zqActPollDispatch(t, env, dispatchID)
	zqActKeys(t, final, "account_id", "created_at", "dispatch_id", "error", "ok", "run_id", "run_url",
		"status", "task_id", "updated_at", "verdict")
	if final["ok"] != true || final["status"] != "done" || final["verdict"] != "done" ||
		final["task_id"] != "actions-canary" || final["account_id"] != acct.ID ||
		final["dispatch_id"] != dispatchID || final["error"] != "" {
		t.Fatalf("final dispatch=%v", final)
	}
	if final["run_id"] != float64(777) || final["run_url"] != "https://example.invalid/runs/777" {
		t.Fatalf("run handle=%v/%v want 777/url", final["run_id"], final["run_url"])
	}
	created, err1 := time.Parse(time.RFC3339Nano, final["created_at"].(string))
	updated, err2 := time.Parse(time.RFC3339Nano, final["updated_at"].(string))
	if err1 != nil || err2 != nil || updated.Before(created) {
		t.Fatalf("dispatch times created=%v updated=%v errs %v/%v", final["created_at"], final["updated_at"], err1, err2)
	}

	puts, branch, content, message, auth, runsQuery := gh.snapshot()
	if puts != 1 || branch != "feature-agent-test" || auth != "Bearer zq-token-value" {
		t.Fatalf("github push puts=%d branch=%q auth=%q", puts, branch, auth)
	}
	if !strings.Contains(content, "# actions canary") || !strings.Contains(message, dispatchID) {
		t.Fatalf("task book/message content=%q message=%q", content, message)
	}
	if !strings.Contains(runsQuery, "head_sha=zqhead123") {
		t.Fatalf("runs query=%q want head_sha pin", runsQuery)
	}
	list := zqActList(t, env)
	if len(list) != 1 || list[0].Health != "ok" || list[0].Inflight != 0 ||
		list[0].LastRunID == nil || *list[0].LastRunID != 777 ||
		list[0].LastRunURL == nil || *list[0].LastRunURL != "https://example.invalid/runs/777" ||
		list[0].LastVerdict == nil || *list[0].LastVerdict != "done" {
		t.Fatalf("account projection after dispatch=%+v", list)
	}
}

// S3 error: dispatch-test terminal failures carry exact status/error and
// mark account health; a queued 202 is never reported as success.
func TestZQActionsDispatchTestFailures(t *testing.T) {
	start := func(t *testing.T, env *zqActEnv, id string) map[string]any {
		t.Helper()
		w := zqActReq(env.h, http.MethodPost, "/api/actions/accounts/"+id+"/dispatch-test", "admin", "apw", `{}`)
		if w.Code != http.StatusAccepted {
			t.Fatalf("dispatch-test code=%d body=%s", w.Code, w.Body.String())
		}
		return zqActPollDispatch(t, env, zqActJSON(t, w)["dispatch_id"].(string))
	}

	t.Run("disabled account", func(t *testing.T) {
		env := zqActSetup(t, func(cfg *Config) { cfg.ActionsGitHubBaseURL = "http://127.0.0.1:1" })
		fields := zqActValidFields()
		fields["enabled"] = false
		acct, _ := zqActAddOK(t, env, fields)
		final := start(t, env, acct.ID)
		if final["status"] != "failed" || !strings.Contains(final["error"].(string), "account disabled") ||
			final["run_id"] != float64(0) || final["verdict"] != "failed" {
			t.Fatalf("disabled dispatch final=%v", final)
		}
	})

	t.Run("resolver error marks down", func(t *testing.T) {
		env := zqActSetup(t, func(cfg *Config) {
			cfg.ActionsTokenResolver = func(ctx context.Context, ref, repo, branch string) (string, error) {
				return "", errors.New("resolve boom")
			}
		})
		acct, _ := zqActAddOK(t, env, zqActValidFields())
		final := start(t, env, acct.ID)
		errStr := final["error"].(string)
		if final["status"] != "failed" || !strings.Contains(errStr, "token resolve failed") ||
			!strings.Contains(errStr, "cred://github/cozzy1141") || strings.Contains(errStr, "zq-token-value") {
			t.Fatalf("resolver dispatch final=%v", final)
		}
		list := zqActList(t, env)
		if len(list) != 1 || list[0].Health != "down" || list[0].LastFailAt == nil || list[0].Inflight != 0 {
			t.Fatalf("account after resolve failure=%+v want down+last_fail_at", list)
		}
	})

	t.Run("no resolver and no broker socket", func(t *testing.T) {
		env := zqActSetup(t, func(cfg *Config) { cfg.ActionsTokenResolver = nil })
		acct, _ := zqActAddOK(t, env, zqActValidFields())
		final := start(t, env, acct.ID)
		if final["status"] != "failed" || !strings.Contains(final["error"].(string), "cred-broker socket not configured") {
			t.Fatalf("no-socket dispatch final=%v", final)
		}
	})

	t.Run("blocked verdict is terminal as-is", func(t *testing.T) {
		gh := zqNewFakeGitHub(t, "actions-canary", "blocked")
		env := zqActSetup(t, func(cfg *Config) { cfg.ActionsGitHubBaseURL = gh.srv.URL })
		acct, _ := zqActAddOK(t, env, zqActValidFields())
		final := start(t, env, acct.ID)
		if final["status"] != "blocked" || final["verdict"] != "blocked" || final["error"] != "" {
			t.Fatalf("blocked dispatch final=%v want status=verdict=blocked", final)
		}
	})
}

// S1/S3: legacy synchronous dispatch/dispatch-test status mapping.
func TestZQActionsLegacyDispatch(t *testing.T) {
	post := func(env *zqActEnv, body string) *httptest.ResponseRecorder {
		return zqActReq(env.h, http.MethodPost, "/api/actions/accounts", "admin", "apw", body)
	}

	// Missing task fields are exact 400s (dispatch has no defaults).
	env := zqActSetup(t, nil)
	zqActAddOK(t, env, zqActValidFields())
	for _, body := range []string{
		`{"op":"dispatch"}`,
		`{"op":"dispatch","task_id":"t1"}`,
		`{"op":"dispatch","task_book":"book"}`,
		`{"op":"dispatch","task_id":"","task_book":""}`,
	} {
		m := zqActWantErr(t, post(env, body), http.StatusBadRequest, "task_id and task_book required")
		if m["error"] != "task_id and task_book required" {
			t.Fatalf("body %s error=%v", body, m["error"])
		}
	}

	// No accounts / all disabled: 503 with a failed result, never fake done.
	empty := zqActSetup(t, nil)
	w := post(empty, `{"op":"dispatch","task_id":"t1","task_book":"book"}`)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("no-account dispatch code=%d want 503 body=%s", w.Code, w.Body.String())
	}
	m := zqActJSON(t, w)
	zqActKeys(t, m, "error", "ok", "result")
	result := m["result"].(map[string]any)
	if m["ok"] != false || result["verdict"] != "failed" || result["task_id"] != "t1" {
		t.Fatalf("no-account dispatch=%v", m)
	}
	disabled := zqActSetup(t, nil)
	fields := zqActValidFields()
	fields["enabled"] = false
	zqActAddOK(t, disabled, fields)
	if w := post(disabled, `{"op":"dispatch","task_id":"t1","task_book":"book"}`); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("all-disabled dispatch code=%d want 503 body=%s", w.Code, w.Body.String())
	}

	// Synchronous success: exact result, task book pushed verbatim.
	gh := zqNewFakeGitHub(t, "task-zq-1", "done")
	okEnv := zqActSetup(t, func(cfg *Config) { cfg.ActionsGitHubBaseURL = gh.srv.URL })
	acct, _ := zqActAddOK(t, okEnv, zqActValidFields())
	w = post(okEnv, `{"op":"dispatch","task_id":"task-zq-1","task_book":"do the thing\nline2"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("legacy dispatch code=%d body=%s", w.Code, w.Body.String())
	}
	m = zqActJSON(t, w)
	zqActKeys(t, m, "accounts", "ok", "result")
	result = m["result"].(map[string]any)
	if result["verdict"] != "done" || result["task_id"] != "task-zq-1" || result["account_id"] != acct.ID ||
		result["run_id"] != float64(777) || result["attempts"] != float64(1) ||
		result["head_sha"] != "zqhead123" || result["account"] != acct.Name {
		t.Fatalf("legacy dispatch result=%v", result)
	}
	if _, _, content, _, _, _ := gh.snapshot(); content != "do the thing\nline2" {
		t.Fatalf("pushed task book=%q want verbatim", content)
	}
	if strings.Contains(w.Body.String(), "zq-token-value") {
		t.Fatalf("dispatch response leaks token: %s", w.Body.String())
	}

	// Legacy dispatch-test supplies canary defaults for omitted fields.
	gh2 := zqNewFakeGitHub(t, "actions-canary", "done")
	canaryEnv := zqActSetup(t, func(cfg *Config) { cfg.ActionsGitHubBaseURL = gh2.srv.URL })
	zqActAddOK(t, canaryEnv, zqActValidFields())
	w = post(canaryEnv, `{"op":"dispatch-test"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("legacy dispatch-test code=%d body=%s", w.Code, w.Body.String())
	}
	result = zqActJSON(t, w)["result"].(map[string]any)
	if result["task_id"] != "actions-canary" || result["verdict"] != "done" {
		t.Fatalf("legacy canary result=%v", result)
	}
	if _, _, content, _, _, _ := gh2.snapshot(); !strings.Contains(content, "# actions canary") {
		t.Fatalf("canary task book=%q", content)
	}

	// Resolver failure and GitHub 401 both map to 502, health down.
	resolveEnv := zqActSetup(t, func(cfg *Config) {
		cfg.ActionsTokenResolver = func(ctx context.Context, ref, repo, branch string) (string, error) {
			return "", errors.New("resolve boom")
		}
	})
	zqActAddOK(t, resolveEnv, zqActValidFields())
	w = post(resolveEnv, `{"op":"dispatch","task_id":"t1","task_book":"book"}`)
	if w.Code != http.StatusBadGateway || !strings.Contains(w.Body.String(), "token resolve failed") {
		t.Fatalf("resolver dispatch code=%d want 502 body=%s", w.Code, w.Body.String())
	}
	gh401 := zqNewFakeGitHub(t, "t1", "done")
	gh401.mu.Lock()
	gh401.putStatus = http.StatusUnauthorized
	gh401.mu.Unlock()
	ghEnv := zqActSetup(t, func(cfg *Config) { cfg.ActionsGitHubBaseURL = gh401.srv.URL })
	zqActAddOK(t, ghEnv, zqActValidFields())
	w = post(ghEnv, `{"op":"dispatch","task_id":"t1","task_book":"book"}`)
	if w.Code != http.StatusBadGateway || !strings.Contains(w.Body.String(), "HTTP 401") {
		t.Fatalf("github 401 dispatch code=%d want 502 body=%s", w.Code, w.Body.String())
	}
	if list := zqActList(t, ghEnv); len(list) != 1 || list[0].Health != "down" || list[0].Inflight != 0 {
		t.Fatalf("account after github 401=%+v want down/inflight 0", list)
	}
}

// Unit: error->status mapping (incl. wrapped), patch extraction, add checks.
func TestZQActionsStatusPatchAndChecksUnits(t *testing.T) {
	statusCases := []struct {
		err  error
		want int
	}{
		{actionsdispatch.ErrDuplicate, http.StatusConflict},
		{fmt.Errorf("wrap: %w", actionsdispatch.ErrDuplicate), http.StatusConflict},
		{actionsdispatch.ErrNotFound, http.StatusNotFound},
		{fmt.Errorf("wrap: %w", actionsdispatch.ErrNotFound), http.StatusNotFound},
		{actionsdispatch.ErrValidation, http.StatusBadRequest},
		{fmt.Errorf("wrap: %w", actionsdispatch.ErrValidation), http.StatusBadRequest},
		{actionsdispatch.ErrNoAccount, http.StatusServiceUnavailable},
		{fmt.Errorf("wrap: %w", actionsdispatch.ErrNoAccount), http.StatusServiceUnavailable},
		{errors.New("boom"), http.StatusBadGateway},
		{nil, http.StatusBadGateway},
	}
	for _, tc := range statusCases {
		if got := statusForActionsErr(tc.err); got != tc.want {
			t.Fatalf("statusForActionsErr(%v)=%d want %d", tc.err, got, tc.want)
		}
	}

	empty := patchFromRequest(actionsRequest{})
	if empty.Name != nil || empty.AgentBranch != nil || empty.TokenRef != nil ||
		empty.Concurrency != nil || empty.Enabled != nil {
		t.Fatalf("empty patchFromRequest=%+v want all nil", empty)
	}
	conc, enabled := 4, false
	full := patchFromRequest(actionsRequest{
		Name: "n", AgentBranch: "b", TokenRef: "cred://x",
		Concurrency: &conc, Enabled: &enabled,
	})
	if full.Name == nil || *full.Name != "n" || full.AgentBranch == nil || *full.AgentBranch != "b" ||
		full.TokenRef == nil || *full.TokenRef != "cred://x" ||
		full.Concurrency == nil || *full.Concurrency != 4 ||
		full.Enabled == nil || *full.Enabled != false {
		t.Fatalf("full patchFromRequest=%+v", full)
	}
	// Owner/repo/id/op never leak into the patch type.
	onlyImmutable := patchFromRequest(actionsRequest{ID: "id", Owner: "o", Repo: "r", Op: "update"})
	if onlyImmutable.Name != nil || onlyImmutable.AgentBranch != nil || onlyImmutable.TokenRef != nil {
		t.Fatalf("immutable-only patch=%+v want nil fields", onlyImmutable)
	}

	good := actionsAddChecks(actionsRequest{TokenRef: "cred://github/x"})
	bad := actionsAddChecks(actionsRequest{TokenRef: "plain"})
	if len(good) != 4 || len(bad) != 4 {
		t.Fatalf("checks len good=%d bad=%d want 4/4", len(good), len(bad))
	}
	if good[0]["name"] != "token_ref_format" || good[0]["ok"] != true || good[0]["status"] != "ok" {
		t.Fatalf("good token check=%v", good[0])
	}
	if bad[0]["ok"] != false || bad[0]["status"] != "ok" {
		t.Fatalf("bad token check=%v want ok=false status=ok", bad[0])
	}
	for _, checks := range [][]map[string]any{good, bad} {
		for _, ch := range checks[1:] {
			if ch["ok"] != false || ch["status"] != "UNKNOWN" {
				t.Fatalf("remote check=%v want ok=false UNKNOWN (never faked pass)", ch)
			}
		}
	}
}

// Unit: dispatch record store copy isolation and update semantics.
func TestZQActionsDispatchRecordStore(t *testing.T) {
	s := newDispatchRecordStore()
	if _, ok := s.get("missing"); ok {
		t.Fatal("get missing ok=true")
	}
	s.update("missing", func(rec *dispatchRecord) { rec.Status = "done" })
	if _, ok := s.get("missing"); ok {
		t.Fatal("update missing created a record")
	}
	before := time.Now().UTC().Add(-time.Hour)
	s.put(&dispatchRecord{DispatchID: "d1", AccountID: "a1", TaskID: "t1",
		Status: "queued", CreatedAt: before, UpdatedAt: before})
	got, ok := s.get("d1")
	if !ok || got.Status != "queued" || got.AccountID != "a1" || got.TaskID != "t1" {
		t.Fatalf("get d1=%+v ok=%v", got, ok)
	}
	got.Status = "mutated-copy"
	again, _ := s.get("d1")
	if again.Status != "queued" {
		t.Fatalf("get returned aliased record, status=%q", again.Status)
	}
	s.update("d1", func(rec *dispatchRecord) {
		rec.Status = "done"
		rec.RunID = 42
		rec.Verdict = "done"
	})
	again, _ = s.get("d1")
	if again.Status != "done" || again.RunID != 42 || again.Verdict != "done" {
		t.Fatalf("after update=%+v", again)
	}
	if !again.UpdatedAt.After(before) || !again.CreatedAt.Equal(before) {
		t.Fatalf("update times created=%v updated=%v", again.CreatedAt, again.UpdatedAt)
	}
}

// Unit: writeActionsAccounts shape with/without account and extra fields.
func TestZQActionsWriteAccountsShape(t *testing.T) {
	path := filepath.Join(t.TempDir(), "accounts.json")
	store := actionsdispatch.NewStore(path)
	acct, err := store.Add(actionsdispatch.Account{
		Name: "n", Owner: "o", Repo: "r", AgentBranch: "b",
		TokenRef: "cred://github/n", Concurrency: 0, Enabled: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	writeActionsAccounts(rec, store, nil, nil)
	m := zqActJSON(t, rec)
	zqActKeys(t, m, "accounts", "ok")
	if m["ok"] != true || len(zqActAccounts(t, m)) != 1 {
		t.Fatalf("writeAccounts nil acct=%v", m)
	}
	rec = httptest.NewRecorder()
	writeActionsAccounts(rec, store, acct, map[string]any{"checks": []string{"c1"}})
	m = zqActJSON(t, rec)
	zqActKeys(t, m, "account", "accounts", "checks", "ok")
	if zqActDecodeAccount(t, m["account"]).ID != acct.ID {
		t.Fatalf("writeAccounts account=%v", m["account"])
	}
}

// Fake cred-broker admin socket for actionsResolveToken contract tests.
type zqFakeBroker struct {
	mu       sync.Mutex
	status   int
	body     string
	method   string
	path     string
	lastBody map[string]any
	hits     int
}

func (b *zqFakeBroker) set(status int, body string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.status, b.body = status, body
}

func zqStartFakeBroker(t *testing.T) (*zqFakeBroker, string) {
	t.Helper()
	dir, err := os.MkdirTemp("", "zq")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "b.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	b := &zqFakeBroker{status: http.StatusOK, body: `{"ok":true,"secret":"broker-secret"}`}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		b.mu.Lock()
		b.method, b.path, b.lastBody = r.Method, r.URL.Path, body
		b.hits++
		status, respBody := b.status, b.body
		b.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		fmt.Fprint(w, respBody)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return b, sock
}

// S4 wiring + S3 error: token resolution contract (override, broker socket
// request shape, every failure mode returns no token).
func TestZQActionsResolveTokenContract(t *testing.T) {
	ctx := context.Background()

	// Injected resolver receives exact args; its error passes through.
	sentinel := errors.New("injected failure")
	var gotRef, gotRepo, gotBranch string
	c := &Collector{cfg: Config{ActionsTokenResolver: func(_ context.Context, ref, repo, branch string) (string, error) {
		gotRef, gotRepo, gotBranch = ref, repo, branch
		return "", sentinel
	}}}
	token, err := c.actionsResolveToken(ctx, "cred://github/cozzy1141", "cozzy1141/helloworld-1", "feature-agent-test")
	if token != "" || !errors.Is(err, sentinel) {
		t.Fatalf("override resolve token=%q err=%v", token, err)
	}
	if gotRef != "cred://github/cozzy1141" || gotRepo != "cozzy1141/helloworld-1" || gotBranch != "feature-agent-test" {
		t.Fatalf("override args ref=%q repo=%q branch=%q", gotRef, gotRepo, gotBranch)
	}

	// No socket (empty or whitespace) is an exact configuration error.
	for _, sock := range []string{"", "   "} {
		c = &Collector{cfg: Config{CredsBrokerSocket: sock}}
		token, err = c.actionsResolveToken(ctx, "cred://github/x", "o/r", "b")
		if token != "" || err == nil || err.Error() != "cred-broker socket not configured" {
			t.Fatalf("socket %q token=%q err=%v", sock, token, err)
		}
	}
	// Nonexistent socket errors and yields no token.
	c = &Collector{cfg: Config{CredsBrokerSocket: filepath.Join(t.TempDir(), "missing.sock")}}
	if token, err = c.actionsResolveToken(ctx, "cred://github/x", "o/r", "b"); token != "" || err == nil {
		t.Fatalf("missing socket token=%q err=%v want error", token, err)
	}

	broker, sock := zqStartFakeBroker(t)
	c = &Collector{cfg: Config{CredsBrokerSocket: sock}}
	token, err = c.actionsResolveToken(ctx, "cred://github/cozzy1141", "cozzy1141/helloworld-1", "feature-agent-test")
	if err != nil || token != "broker-secret" {
		t.Fatalf("broker resolve token=%q err=%v", token, err)
	}
	broker.mu.Lock()
	method, path, body, hits := broker.method, broker.path, broker.lastBody, broker.hits
	broker.mu.Unlock()
	if method != http.MethodPost || path != "/v1/keystore/resolve" || hits != 1 {
		t.Fatalf("broker request %s %s hits=%d", method, path, hits)
	}
	zqActKeys(t, body, "actor", "kind", "name", "ref", "repo")
	if body["actor"] != "dash-actions" || body["name"] != "github/cozzy1141" ||
		body["kind"] != "github-actions" || body["repo"] != "cozzy1141/helloworld-1" ||
		body["ref"] != "refs/heads/feature-agent-test" {
		t.Fatalf("broker resolve body=%v", body)
	}
	// Ref without the cred:// prefix is sent as-is (TrimPrefix no-op).
	if _, err = c.actionsResolveToken(ctx, "github/plain", "o/r", "b"); err != nil {
		t.Fatal(err)
	}
	broker.mu.Lock()
	if broker.lastBody["name"] != "github/plain" {
		t.Fatalf("plain ref name=%v", broker.lastBody["name"])
	}
	broker.mu.Unlock()

	failures := []struct {
		status int
		body   string
		substr string
	}{
		{http.StatusForbidden, `{"ok":false,"error":"policy denied"}`, "resolve cred://github/cozzy1141: policy denied"},
		{http.StatusOK, `{"ok":false,"error":"nope"}`, "resolve cred://github/cozzy1141: nope"},
		{http.StatusOK, `{"ok":true,"secret":""}`, "broker resolve HTTP 200"},
		{http.StatusOK, `{"ok":true}`, "broker resolve HTTP 200"},
		{http.StatusInternalServerError, `{}`, "broker resolve HTTP 500"},
		{http.StatusOK, `not json`, "broker resolve HTTP 200"},
		{http.StatusOK, `{"ok":true,"secret":"broker-secret","error":"ignored"}`, ""}, // success ignores error field
	}
	for _, tc := range failures {
		broker.set(tc.status, tc.body)
		token, err = c.actionsResolveToken(ctx, "cred://github/cozzy1141", "cozzy1141/helloworld-1", "feature-agent-test")
		if tc.substr == "" {
			if err != nil || token != "broker-secret" {
				t.Fatalf("status=%d body=%s token=%q err=%v want success", tc.status, tc.body, token, err)
			}
			continue
		}
		if token != "" || err == nil || !strings.Contains(err.Error(), tc.substr) {
			t.Fatalf("status=%d body=%s token=%q err=%v want containing %q", tc.status, tc.body, token, err, tc.substr)
		}
		if strings.Contains(err.Error(), "broker-secret") {
			t.Fatalf("resolve error leaks secret: %v", err)
		}
	}
}
