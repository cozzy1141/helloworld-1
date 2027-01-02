package dash

// evidence-events-table (change_kind=infra): S1 login/actions write evidence,
// S4 wiring startup self-report, S6 behavior evidence status text,
// S8 presentation empty state is neutral, never Error-red/fake hit.

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

type evidenceCapture struct {
	mu   sync.Mutex
	rows []bridgedb.EvidenceEvent
}

func (e *evidenceCapture) record(_ context.Context, ev bridgedb.EvidenceEvent) (bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.rows = append(e.rows, ev)
	return true, nil
}

func (e *evidenceCapture) has(keywordPart string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, r := range e.rows {
		if strings.Contains(r.Keyword, keywordPart) {
			return true
		}
	}
	return false
}

func TestDashEvidenceLoginAndStartup(t *testing.T) {
	cap := &evidenceCapture{}
	dir := t.TempDir()
	c := New(loadRouter(t, ""), Config{
		Version: "rev-test", DashPassword: "s3cret-pw",
		ActionsAccountsPath: filepath.Join(dir, "actions-accounts.json"),
		EvidenceRecorder:    cap.record,
	})
	// S4: startup self-report (wiring + password-gate enable flag audit).
	if !cap.has("wiring") {
		t.Fatalf("startup wiring evidence missing: %+v", cap.rows)
	}
	foundFlag := false
	for _, r := range cap.rows {
		if r.Flag != nil && r.Flag.FlagName == "BRIDGE_DASH_PASSWORD" && r.Flag.NewValue == "on" {
			foundFlag = true
		}
		if strings.Contains(r.Value, "s3cret-pw") {
			t.Fatal("evidence value leaks dash password")
		}
	}
	if !foundFlag {
		t.Fatalf("password gate flag_audit evidence missing: %+v", cap.rows)
	}

	h := c.Handler("")
	form := url.Values{"password": {"s3cret-pw"}}
	req := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(form.Encode()))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusSeeOther {
		t.Fatalf("login code=%d", rec.Code)
	}
	if !cap.has("dash_login_ok") {
		t.Fatalf("dash_login_ok evidence missing: %+v", cap.rows)
	}
}

func TestDashEvidenceActionsAddAndDispatchTerminal(t *testing.T) {
	cap := &evidenceCapture{}
	dir := t.TempDir()
	st, err := NewAdminStore(filepath.Join(dir, "admins.json"), filepath.Join(dir, "audit.jsonl"), "", "")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertUser("admin", "apw", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	c := New(loadRouter(t, ""), Config{
		Version: "rev-test", AdminStore: st,
		ActionsAccountsPath:  filepath.Join(dir, "actions-accounts.json"),
		ActionsGitHubBaseURL: "http://127.0.0.1:1",
		ActionsTokenResolver: func(ctx context.Context, ref, repo, branch string) (string, error) {
			return "never-returned-token", nil
		},
		EvidenceRecorder: cap.record,
	})
	h := c.Handler("")
	add := `{"op":"add","name":"cozzy1141","owner":"cozzy1141","repo":"helloworld-1","agent_branch":"feature-agent-test","token_ref":"cred://github/cozzy1141","concurrency":0}`
	if w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", add); w.Code != http.StatusOK {
		t.Fatalf("add=%d body=%s", w.Code, w.Body.String())
	}
	if !cap.has("actions_add") {
		t.Fatalf("actions_add evidence missing: %+v", cap.rows)
	}
	for _, r := range cap.rows {
		if strings.Contains(r.Value, "never-returned-token") {
			t.Fatal("evidence value leaks token")
		}
	}
	// Dispatch-test against an unreachable GitHub base reaches a terminal
	// state; the terminal verdict must land as an evidence row (S9 surface).
	list, err := c.actionsStore().List()
	if err != nil || len(list) != 1 {
		t.Fatalf("accounts=%v err=%v", list, err)
	}
	if w := doReq(h, "POST", "/api/actions/accounts/"+list[0].ID+"/dispatch-test", "admin", "apw", `{}`); w.Code != http.StatusAccepted && w.Code != http.StatusOK {
		t.Fatalf("dispatch-test=%d body=%s", w.Code, w.Body.String())
	}
	deadline := time.Now().Add(15 * time.Second)
	for !cap.has("actions_dispatch_terminal") && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if !cap.has("actions_dispatch_terminal") {
		t.Fatalf("dispatch terminal evidence missing: %+v", cap.rows)
	}
}

func TestDashEvidenceStatusPresentation(t *testing.T) {
	// S8: no evidence -> neutral empty text, no Error, no fake hit.
	c := New(loadRouter(t, ""), Config{Version: "rev-test",
		EvidenceLister: func(ctx context.Context, limit int) ([]bridgedb.EvidenceEvent, error) {
			return nil, nil
		}})
	rec := httptest.NewRecorder()
	c.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events", nil))
	body := rec.Body.String()
	if rec.Code != http.StatusOK || !strings.Contains(body, "暂无证据") || strings.Contains(body, "Error") {
		t.Fatalf("empty evidence status code=%d body=%s", rec.Code, body)
	}
	// S6: hit -> badge text with keyword/component/revision/ts pointable.
	c2 := New(loadRouter(t, ""), Config{Version: "rev-test",
		EvidenceLister: func(ctx context.Context, limit int) ([]bridgedb.EvidenceEvent, error) {
			return []bridgedb.EvidenceEvent{{RowID: "r1",
				Keyword: bridgedb.EvidenceKeywordWritten + ":dash_login_ok",
				Value:   "ok", Component: "dash", Revision: "rev-1", TS: 1700000000000}}, nil
		}})
	rec = httptest.NewRecorder()
	c2.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events", nil))
	body = rec.Body.String()
	for _, want := range []string{"证据命中", "evidence_event_written", "dash", "rev-1", "1700000000000"} {
		if !strings.Contains(body, want) {
			t.Fatalf("evidence status missing %q body=%s", want, body)
		}
	}
}

func TestDashEvidenceStatusFaultIsError(t *testing.T) {
	// S8: a real read failure is the only red/error presentation.
	c := New(loadRouter(t, ""), Config{Version: "rev-test",
		EvidenceLister: func(ctx context.Context, limit int) ([]bridgedb.EvidenceEvent, error) {
			return nil, context.DeadlineExceeded
		}})
	rec := httptest.NewRecorder()
	c.Handler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events", nil))
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "证据故障") {
		t.Fatalf("fault status code=%d body=%s", rec.Code, rec.Body.String())
	}
}
