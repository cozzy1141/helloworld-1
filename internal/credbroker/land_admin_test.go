package credbroker

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

// Admin land wiring (PLAN §1.4 trunk shadow exit): POST /v1/land exists only
// on the admin plane, reuses trunk.DecideLand, and the two operator switches
// stay server-side env (default off). The caller can neither widen the repo
// whitelist nor smuggle switch values in the request body. Real-mode push
// wiring is covered by land_push_test.go; with no git entry configured a
// real-mode request is still denied closed instead of pushing main.

func newLandAdminServer(t *testing.T) *Server {
	t.Helper()
	audit, err := OpenAuditLog(filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	return NewServer(nil, audit, map[string]Entry{})
}

func landAdminBody(mut func(map[string]any)) string {
	body := map[string]any{
		"repo":     "stickland1101/bridge",
		"train_id": "train-land-1",
		"candidate": map[string]any{
			"parent_sha": strings.Repeat("a", 40),
			"head_sha":   strings.Repeat("b", 40),
			"tree_hash":  strings.Repeat("c", 40),
		},
		"tested_tree_hash":   strings.Repeat("c", 40),
		"verdict":            "GREEN",
		"live_main_head":     strings.Repeat("a", 40),
		"expected_main_head": strings.Repeat("a", 40),
	}
	if mut != nil {
		mut(body)
	}
	raw, _ := json.Marshal(body)
	return string(raw)
}

func postLand(t *testing.T, h http.Handler, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/v1/land", strings.NewReader(body))
	req.RemoteAddr = "127.0.0.1:12345"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("land response not JSON (HTTP %d): %v: %s", rec.Code, err, rec.Body.String())
	}
	return rec.Code, out
}

func TestAdminLandDeniedClosedByDefaultSwitches(t *testing.T) {
	t.Setenv("TRUNK_LAND_ENABLED", "")
	t.Setenv("TRUNK_LAND_REAL", "")
	srv := newLandAdminServer(t)
	code, out := postLand(t, srv.AdminHandler(), landAdminBody(nil))
	if code != http.StatusOK {
		t.Fatalf("POST /v1/land = HTTP %d %v, want 200 decision JSON", code, out)
	}
	if out["ok"] != false || out["action"] != "denied" || out["code"] != "land-disabled" || out["pushed"] != false {
		t.Fatalf("default-switch decision = %v, want denied land-disabled pushed=false", out)
	}
}

func TestAdminLandShadowWouldLandNeverPushes(t *testing.T) {
	t.Setenv("TRUNK_LAND_ENABLED", "1")
	t.Setenv("TRUNK_LAND_REAL", "")
	srv := newLandAdminServer(t)
	// Caller smuggles real-mode env in the body; server env must win.
	code, out := postLand(t, srv.AdminHandler(), landAdminBody(func(b map[string]any) {
		b["env"] = map[string]any{"TRUNK_LAND_ENABLED": "1", "TRUNK_LAND_REAL": "1"}
	}))
	if code != http.StatusOK || out["ok"] != true || out["mode"] != "shadow" ||
		out["action"] != "would-land" || out["pushed"] != false {
		t.Fatalf("shadow decision HTTP %d = %v, want 200 would-land shadow pushed=false", code, out)
	}
}

func TestAdminLandRealSwitchWithoutGitEntryDeniedClosed(t *testing.T) {
	t.Setenv("TRUNK_LAND_ENABLED", "1")
	t.Setenv("TRUNK_LAND_REAL", "1")
	srv := newLandAdminServer(t)
	code, out := postLand(t, srv.AdminHandler(), landAdminBody(nil))
	if code != http.StatusOK || out["ok"] != false || out["code"] != "push-failed" || out["pushed"] != false {
		t.Fatalf("real-mode decision HTTP %d = %v, want denied push-failed pushed=false", code, out)
	}
}

func TestAdminLandRejectsRedGateAndCallerWhitelist(t *testing.T) {
	t.Setenv("TRUNK_LAND_ENABLED", "1")
	t.Setenv("TRUNK_LAND_REAL", "")
	srv := newLandAdminServer(t)

	_, out := postLand(t, srv.AdminHandler(), landAdminBody(func(b map[string]any) {
		b["verdict"] = "RED"
	}))
	if out["ok"] != false || out["code"] != "train-not-green" || out["pushed"] != false {
		t.Fatalf("RED decision = %v, want denied train-not-green", out)
	}

	_, out = postLand(t, srv.AdminHandler(), landAdminBody(func(b map[string]any) {
		b["repo"] = "evil/repo"
		b["whitelist"] = map[string]any{"evil/repo": "git/github"}
	}))
	if out["ok"] != false || out["code"] != "repo-not-whitelisted" || out["pushed"] != false {
		t.Fatalf("caller-whitelist decision = %v, want denied repo-not-whitelisted", out)
	}
}

func TestAdminLandAdminPlaneOnly(t *testing.T) {
	t.Setenv("TRUNK_LAND_ENABLED", "1")
	srv := newLandAdminServer(t)

	req := httptest.NewRequest(http.MethodPost, "/v1/land", strings.NewReader(landAdminBody(nil)))
	req.RemoteAddr = "127.0.0.1:12345"
	rec := httptest.NewRecorder()
	srv.DataHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("data-plane POST /v1/land = HTTP %d, want 404", rec.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "/v1/land", nil)
	req.RemoteAddr = "127.0.0.1:12345"
	rec = httptest.NewRecorder()
	srv.AdminHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("admin GET /v1/land = HTTP %d, want 405", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/v1/land", strings.NewReader(landAdminBody(nil)))
	req.RemoteAddr = "203.0.113.9:12345"
	rec = httptest.NewRecorder()
	srv.AdminHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("untrusted POST /v1/land = HTTP %d %s, want 403", rec.Code, rec.Body.String())
	}
}
