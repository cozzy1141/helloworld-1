package dash

// Mutation-strengthening assertions for evidence paths (slow-lane gremlins).

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func TestDashEvidenceDirectDBStartupAndHandle(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "bridge.db")
	c := New(loadRouter(t, ""), Config{
		BridgeDBPath: dbPath, EvidenceDBPath: dbPath,
		DashPassword: "pw-not-recorded", Version: "v9",
		ActionsAccountsPath: filepath.Join(dir, "actions-accounts.json"),
	})
	st, err := bridgedb.Open(context.Background(), bridgedb.Options{Path: dbPath, NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	items, err := st.ListEvidenceEvents(context.Background(), 50)
	if err != nil {
		t.Fatal(err)
	}
	joined := ""
	for _, it := range items {
		joined += it.RowID + "|" + it.Keyword + "|" + it.Value + "|" + it.Revision + "\n"
	}
	for _, want := range []string{"wiring:dash", "wiring:dash_actions", "BRIDGE_DASH_PASSWORD", "flag_audit_written", "v9"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("startup evidence missing %q in %q", want, joined)
		}
	}
	if strings.Contains(joined, "pw-not-recorded") {
		t.Fatal("password leaked into evidence")
	}
	req := httptest.NewRequest(http.MethodGet, "/api/evidence-events?limit=abc", nil)
	rec := httptest.NewRecorder()
	c.handleEvidenceEvents(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("handle status=%d body=%s", rec.Code, rec.Body)
	}
	var body struct {
		StatusText string `json:"status_text"`
		Evidence   []struct {
			Keyword string `json:"keyword"`
		} `json:"evidence"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(body.StatusText, "证据命中") || len(body.Evidence) == 0 {
		t.Fatalf("handle body=%+v", body)
	}
	// Limit edges fall back to default, never error.
	for _, q := range []string{"limit=0", "limit=201", "limit=-1", "limit=1"} {
		rec = httptest.NewRecorder()
		c.handleEvidenceEvents(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events?"+q, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status=%d", q, rec.Code)
		}
	}
	req = httptest.NewRequest(http.MethodPost, "/login", strings.NewReader("password=wrong"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	c.passwordGate(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {})).ServeHTTP(rec, req)
	items, _ = st.ListEvidenceEvents(context.Background(), 50)
	found := false
	for _, it := range items {
		if strings.Contains(it.Keyword, "dash_login_fail") {
			found = true
		}
		if strings.Contains(it.Value, "wrong") {
			t.Fatalf("login value leaked password: %+v", it)
		}
	}
	if !found {
		t.Fatal("login fail evidence missing")
	}
}

func TestDashEvidenceRecordTruncationAndSocketFallback(t *testing.T) {
	var got []bridgedb.EvidenceEvent
	c := New(loadRouter(t, ""), Config{Version: "",
		EvidenceRecorder: func(_ context.Context, ev bridgedb.EvidenceEvent) (bool, error) {
			got = append(got, ev)
			return true, nil
		}})
	// Recorder configured but no password/actions: startup wiring only.
	base := len(got)
	c.recordEvidence("row", "suffix", strings.Repeat("v", 600), nil)
	if len(got) != base+1 {
		t.Fatalf("recorded=%+v", got)
	}
	last := got[len(got)-1]
	if len(last.Value) != 512 || last.Revision != "dash" ||
		last.Keyword != "evidence_event_written:suffix" || last.Component != "dash" {
		t.Fatalf("recorded=%+v", last)
	}
	dir := t.TempDir()
	c2 := New(loadRouter(t, ""), Config{BridgeDBSocket: filepath.Join(dir, "nope.sock"),
		BridgeDBPath: filepath.Join(dir, "bridge.db")})
	c2.recordEvidence("row", "suffix", "v", nil)
	if _, err := os.Stat(filepath.Join(dir, "bridge.db")); !os.IsNotExist(err) {
		t.Fatalf("socket path must not direct-write DB, stat err=%v", err)
	}
	sample := bridgedb.BackpressureSample{ObservedAtMS: time.Now().UnixMilli(), Subject: "integration"}
	c2.writeBackpressureSample(sample)
	if _, err := os.Stat(filepath.Join(dir, "bridge.db")); !os.IsNotExist(err) {
		t.Fatalf("backpressure guard stat err=%v", err)
	}
	c3 := New(loadRouter(t, ""), Config{BridgeDBPath: filepath.Join(dir, "bridge.db")})
	c3.writeBackpressureSample(sample)
	if _, err := os.Stat(filepath.Join(dir, "bridge.db")); err != nil {
		t.Fatalf("backpressure direct write should create DB: %v", err)
	}
}
