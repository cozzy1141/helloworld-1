package dash

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// change_kind=api+ui; scenarios S1-S8 frozen then_hash=1b90d9e3a6ccbed734725141a2a84720e78069b3f1c4084d8d8fe66e5a8b16e7
// S1 happy derive, S2 boundary, S3 error steps, S4 wiring+rotate, S5 regression in actions_test.go.

type fakeGH struct {
	login    string
	userCode int
	repos    []string            // repo names owned by login
	branches map[string][]string // repo -> branches
	workflow map[string]bool     // repo@branch -> session.yml present
	sawAuth  []string
}

func (f *fakeGH) handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.sawAuth = append(f.sawAuth, r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/user":
			if f.userCode != 0 && f.userCode != 200 {
				w.WriteHeader(f.userCode)
				fmt.Fprint(w, `{"message":"Bad credentials"}`)
				return
			}
			fmt.Fprintf(w, `{"login":%q}`, f.login)
		case r.URL.Path == "/user/repos":
			var out []map[string]any
			for _, name := range f.repos {
				out = append(out, map[string]any{"name": name, "owner": map[string]any{"login": f.login}})
			}
			_ = json.NewEncoder(w).Encode(out)
		case strings.HasPrefix(r.URL.Path, "/repos/") && strings.HasSuffix(r.URL.Path, "/branches"):
			repo := strings.Split(r.URL.Path, "/")[3]
			var out []map[string]any
			for _, b := range f.branches[repo] {
				out = append(out, map[string]any{"name": b})
			}
			_ = json.NewEncoder(w).Encode(out)
		case strings.Contains(r.URL.Path, "/contents/.github/workflows/session.yml"):
			repo := strings.Split(r.URL.Path, "/")[3]
			if f.workflow[repo+"@"+r.URL.Query().Get("ref")] {
				fmt.Fprint(w, `{"name":"session.yml"}`)
				return
			}
			w.WriteHeader(404)
			fmt.Fprint(w, `{"message":"Not Found"}`)
		default:
			w.WriteHeader(404)
			fmt.Fprint(w, `{"message":"Not Found"}`)
		}
	})
}

type putCall struct{ name, owner, repo, token string }

func tokenDash(t *testing.T, gh *fakeGH, putErr error) (http.Handler, string, *[]putCall) {
	t.Helper()
	srv := httptest.NewServer(gh.handler())
	t.Cleanup(srv.Close)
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
	puts := &[]putCall{}
	accountsPath := filepath.Join(dir, "actions-accounts.json")
	c := New(loadRouter(t, ""), Config{AdminStore: st, ActionsAccountsPath: accountsPath,
		ActionsGitHubBaseURL: srv.URL,
		ActionsTokenPutter: func(ctx context.Context, name, owner, repo, token string) error {
			*puts = append(*puts, putCall{name, owner, repo, token})
			return putErr
		}})
	return c.Handler(""), accountsPath, puts
}

func happyGH() *fakeGH {
	return &fakeGH{login: "cozzy1141", repos: []string{"other", "helloworld-1"},
		branches: map[string][]string{"helloworld-1": {"main", "feature-agent-test", "feature-agent-pi"}, "other": {"feature-agent-x"}},
		workflow: map[string]bool{"helloworld-1@feature-agent-pi": true, "helloworld-1@feature-agent-test": true, "other@feature-agent-x": true}}
}

func TestAddTokenDerivesAccount(t *testing.T) {
	gh := happyGH()
	h, path, puts := tokenDash(t, gh, nil)
	w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", `{"op":"add-token","token":"  tok-secret-1  "}`)
	if w.Code != 200 {
		t.Fatalf("add-token=%d body=%s", w.Code, w.Body.String())
	}
	body := w.Body.String()
	for _, want := range []string{`"owner":"cozzy1141"`, `"repo":"helloworld-1"`, `"agent_branch":"feature-agent-pi"`,
		`"token_ref":"cred://github/cozzy1141"`, `"concurrency":0`, `"rotated":false`} {
		if !strings.Contains(body, want) {
			t.Errorf("resp missing %s: %s", want, body)
		}
	}
	if strings.Contains(body, "tok-secret-1") {
		t.Errorf("token leaked in response")
	}
	raw, _ := os.ReadFile(path)
	if strings.Contains(string(raw), "tok-secret-1") {
		t.Errorf("token leaked in accounts file")
	}
	if len(*puts) != 1 || (*puts)[0] != (putCall{"github/cozzy1141", "cozzy1141", "helloworld-1", "tok-secret-1"}) {
		t.Errorf("put calls=%+v", *puts)
	}
	for _, a := range gh.sawAuth {
		if a != "Bearer tok-secret-1" {
			t.Errorf("github auth=%q", a)
		}
	}
	// S4: repeat owner = rotate, not 409, still one account.
	w = doReq(h, "POST", "/api/actions/accounts", "admin", "apw", `{"op":"add-token","token":"tok-secret-2"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"rotated":true`) {
		t.Fatalf("rotate=%d body=%s", w.Code, w.Body.String())
	}
	w = doReq(h, "GET", "/api/actions/accounts", "admin", "apw", "")
	var list struct {
		Accounts []map[string]any `json:"accounts"`
	}
	_ = json.Unmarshal(w.Body.Bytes(), &list)
	if len(list.Accounts) != 1 {
		t.Fatalf("accounts=%d want 1", len(list.Accounts))
	}
	if len(*puts) != 2 || (*puts)[1].token != "tok-secret-2" {
		t.Errorf("rotate put=%+v", *puts)
	}
}

func TestAddTokenBranchAndRepoFallback(t *testing.T) {
	// no helloworld-1; first repo lacks workflow, second qualifies; branch test preferred over other.
	gh := &fakeGH{login: "alice", repos: []string{"aaa", "bbb"},
		branches: map[string][]string{"aaa": {"feature-agent-pi"}, "bbb": {"feature-agent-z", "feature-agent-test"}},
		workflow: map[string]bool{"bbb@feature-agent-test": true, "bbb@feature-agent-z": true}}
	h, _, _ := tokenDash(t, gh, nil)
	w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", `{"op":"add-token","token":"tok"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"repo":"bbb"`) ||
		!strings.Contains(w.Body.String(), `"agent_branch":"feature-agent-test"`) {
		t.Fatalf("fallback=%d body=%s", w.Code, w.Body.String())
	}
}

func TestAddTokenOverrides(t *testing.T) {
	gh := happyGH()
	h, _, puts := tokenDash(t, gh, nil)
	w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw",
		`{"op":"add-token","token":"tok","repo":"other","agent_branch":"feature-agent-x","concurrency":3}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"repo":"other"`) ||
		!strings.Contains(w.Body.String(), `"agent_branch":"feature-agent-x"`) ||
		!strings.Contains(w.Body.String(), `"concurrency":3`) {
		t.Fatalf("override=%d body=%s", w.Code, w.Body.String())
	}
	if len(*puts) != 1 || (*puts)[0].repo != "other" {
		t.Errorf("put repo=%+v", *puts)
	}
}

func TestAddTokenErrors(t *testing.T) {
	cases := []struct {
		name    string
		gh      *fakeGH
		putErr  error
		body    string
		wantSub string
	}{
		{"empty", happyGH(), nil, `{"op":"add-token","token":"  "}`, "token"},
		{"negconc", happyGH(), nil, `{"op":"add-token","token":"tok","concurrency":-1}`, "并发"},
		{"401", &fakeGH{login: "x", userCode: 401}, nil, `{"op":"add-token","token":"bad"}`, "/user"},
		{"norepo", &fakeGH{login: "alice", repos: []string{"plain"},
			branches: map[string][]string{"plain": {"main"}}, workflow: map[string]bool{}},
			nil, `{"op":"add-token","token":"tok"}`, "agent 仓"},
		{"nobranch-override", happyGH(), nil,
			`{"op":"add-token","token":"tok","repo":"helloworld-1","agent_branch":"feature-agent-nope"}`, "分支"},
		{"noworkflow-override", &fakeGH{login: "alice", repos: []string{"r"},
			branches: map[string][]string{"r": {"feature-agent-pi"}}, workflow: map[string]bool{}},
			nil, `{"op":"add-token","token":"tok","repo":"r"}`, "workflow"},
		{"putfail", happyGH(), fmt.Errorf("broker down"), `{"op":"add-token","token":"tok"}`, "入库"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, path, puts := tokenDash(t, tc.gh, tc.putErr)
			w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", tc.body)
			if w.Code == 200 {
				t.Fatalf("want error, got 200 %s", w.Body.String())
			}
			if !strings.Contains(w.Body.String(), tc.wantSub) {
				t.Errorf("error should name step %q: %s", tc.wantSub, w.Body.String())
			}
			if strings.Contains(w.Body.String(), `"token":"tok"`) {
				t.Errorf("token echoed")
			}
			if raw, err := os.ReadFile(path); err == nil && strings.Contains(string(raw), "cozzy1141") {
				t.Errorf("account persisted on failure: %s", raw)
			}
			if tc.name != "putfail" && len(*puts) != 0 {
				t.Errorf("vault put on probe failure: %+v", *puts)
			}
		})
	}
}

func TestAddTokenViewerForbidden(t *testing.T) {
	h, _, puts := tokenDash(t, happyGH(), nil)
	w := doReq(h, "POST", "/api/actions/accounts", "view", "vpw", `{"op":"add-token","token":"tok"}`)
	if w.Code != http.StatusForbidden || len(*puts) != 0 {
		t.Fatalf("viewer=%d puts=%v", w.Code, *puts)
	}
}

func TestPickAgentBranchAndHelpers(t *testing.T) {
	cases := map[string][]string{
		"feature-agent-pi":   {"feature-agent-test", "feature-agent-pi", "main"},
		"feature-agent-test": {"feature-agent-z", "feature-agent-test"},
		"feature-agent-a":    {"feature-agent-b", "feature-agent-a"},
		"":                   {"main", "feat/x"},
	}
	for want, in := range cases {
		if got := pickAgentBranch(in); got != want {
			t.Errorf("pickAgentBranch(%v)=%q want %q", in, got, want)
		}
	}
	if stepStatus(fmt.Errorf("x")) != 502 || stepStatus(stepErr(400, "y")) != 400 {
		t.Errorf("stepStatus mapping wrong")
	}
	checks := actionsTokenChecks("o", "r", "feature-agent-pi", "cred://github/o")
	if len(checks) != 5 || checks[0]["detail"] != "o" || checks[1]["detail"] != "o/r" ||
		checks[4]["detail"] != "cred://github/o" {
		t.Errorf("checks=%v", checks)
	}
	for _, c := range checks {
		if c["ok"] != true || c["status"] != "ok" {
			t.Errorf("check not ok: %v", c)
		}
	}
}

func TestAddTokenOwnerPrefixAndForeignRepos(t *testing.T) {
	gh := happyGH()
	h, _, _ := tokenDash(t, gh, nil)
	w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw",
		`{"op":"add-token","token":"tok","repo":"cozzy1141/other"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"repo":"other"`) ||
		!strings.Contains(w.Body.String(), `"agent_branch":"feature-agent-x"`) {
		t.Fatalf("owner-prefix override=%d %s", w.Code, w.Body.String())
	}
	// same owner, different repo: second account, not rotate of first.
	w = doReq(h, "POST", "/api/actions/accounts", "admin", "apw", `{"op":"add-token","token":"tok2"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"rotated":false`) ||
		!strings.Contains(w.Body.String(), `"repo":"helloworld-1"`) {
		t.Fatalf("second repo=%d %s", w.Code, w.Body.String())
	}
}

func TestAddTokenNoLoginAndServerError(t *testing.T) {
	gh := &fakeGH{login: "", repos: nil}
	h, _, puts := tokenDash(t, gh, nil)
	w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", `{"op":"add-token","token":"tok"}`)
	if w.Code != 502 || !strings.Contains(w.Body.String(), "login") || len(*puts) != 0 {
		t.Fatalf("no-login=%d %s puts=%v", w.Code, w.Body.String(), *puts)
	}
	gh2 := &fakeGH{login: "x", userCode: 500}
	h2, _, _ := tokenDash(t, gh2, nil)
	w = doReq(h2, "POST", "/api/actions/accounts", "admin", "apw", `{"op":"add-token","token":"tok"}`)
	if w.Code != 502 || !strings.Contains(w.Body.String(), "500") {
		t.Fatalf("gh500=%d %s", w.Code, w.Body.String())
	}
}
