package laneqsink

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestEnvGateBlocksDispatchOptIn(t *testing.T) {
	e := newTestEnv(t)
	cfg := e.config("shadow")
	var got EnvGateRequest
	cfg.EnvGate = func(req EnvGateRequest) (bool, string) {
		got = req
		return false, "provider_model=FAIL settings mismatch"
	}
	svc, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(svc)
	defer srv.Close()
	payload := map[string]any{"ticket_id": "t-gate", "agent_type": "custom:pi-remote",
		"working_dir": "/work/bridge", "model": "STABLE_MODEL", "prompt": makePrompt("GATE")}
	status, body, _ := postDispatch(t, srv.URL+"/dispatch", "d-gate-1", payload)
	if status != http.StatusServiceUnavailable || !strings.Contains(body, "env_assert_blocked") {
		t.Fatalf("blocked status=%d body=%s", status, body)
	}
	if got.Workdir != "/work/bridge" || got.FolderID != 74 || got.Provider == "" || got.Model == "" || len(got.SettingsPaths) != 2 {
		t.Fatalf("gate request = %+v", got)
	}
	// Blocked reject is not memoized: same dispatch_id can retry after fix.
	recs, _ := ReadRecords(e.ledgerPath, 10)
	if len(recs) != 0 {
		t.Fatalf("blocked dispatch recorded: %+v", recs)
	}
	cfg2 := e.config("shadow")
	cfg2.EnvGate = func(EnvGateRequest) (bool, string) { return true, "" }
	svc2, err := New(cfg2)
	if err != nil {
		t.Fatal(err)
	}
	srv2 := httptest.NewServer(svc2)
	defer srv2.Close()
	status, body, _ = postDispatch(t, srv2.URL+"/dispatch", "d-gate-1", payload)
	if status != http.StatusOK {
		t.Fatalf("retry after gate pass status=%d body=%s", status, body)
	}
}

func TestEnvGateNilOffByDefault(t *testing.T) {
	e := newTestEnv(t)
	svc, err := New(e.config("shadow"))
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(svc)
	defer srv.Close()
	status, body, _ := postDispatch(t, srv.URL+"/dispatch", "d-gate-off", map[string]any{
		"ticket_id": "t-off", "agent_type": "custom:pi-remote",
		"working_dir": "/work/bridge", "model": "STABLE_MODEL", "prompt": makePrompt("OFF")})
	if status != http.StatusOK {
		t.Fatalf("nil gate status=%d body=%s", status, body)
	}
}
