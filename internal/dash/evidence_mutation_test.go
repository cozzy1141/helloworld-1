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
	for _, want := range []string{"wiring:dash", "wiring:dash_actions", "BRIDGE_DASH_PASSWORD", "v9"} {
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

func TestDashEvidenceHandleBranches(t *testing.T) {
	dir := t.TempDir()
	// Lister error -> 503 证据故障, never empty-state.
	c := New(loadRouter(t, ""), Config{EvidenceLister: func(context.Context, int) ([]bridgedb.EvidenceEvent, error) {
		return nil, context.DeadlineExceeded
	}})
	rec := httptest.NewRecorder()
	c.handleEvidenceEvents(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events", nil))
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "证据故障") {
		t.Fatalf("lister error=%d %s", rec.Code, rec.Body)
	}
	// Lister empty -> neutral 暂无证据.
	c = New(loadRouter(t, ""), Config{EvidenceLister: func(context.Context, int) ([]bridgedb.EvidenceEvent, error) {
		return nil, nil
	}})
	rec = httptest.NewRecorder()
	c.handleEvidenceEvents(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events?limit=5", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "暂无证据") {
		t.Fatalf("lister empty=%d %s", rec.Code, rec.Body)
	}
	// Missing DB file -> empty, not error, and handle must not create it.
	missing := filepath.Join(dir, "missing.db")
	c = New(loadRouter(t, ""), Config{EvidenceDBPath: missing})
	// New() startup evidence creates the DB; remove to exercise missing path
	// with a fresh collector whose startup is recorder-gated off.
	_ = os.Remove(missing)
	_ = os.Remove(missing + "-wal")
	_ = os.Remove(missing + "-shm")
	c2 := &Collector{cfg: Config{EvidenceDBPath: missing}}
	rec = httptest.NewRecorder()
	c2.handleEvidenceEvents(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "暂无证据") {
		t.Fatalf("missing db=%d %s", rec.Code, rec.Body)
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) {
		t.Fatalf("handle created DB: %v", err)
	}
	// Unreachable socket -> 503.
	c3 := &Collector{cfg: Config{BridgeDBSocket: filepath.Join(dir, "nope.sock")}}
	rec = httptest.NewRecorder()
	c3.handleEvidenceEvents(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("socket handle=%d %s", rec.Code, rec.Body)
	}
	// Actions audit dual-write keyword mapping; non-actions audit no evidence.
	var got []bridgedb.EvidenceEvent
	c4 := New(loadRouter(t, ""), Config{EvidenceRecorder: func(_ context.Context, ev bridgedb.EvidenceEvent) (bool, error) {
		got = append(got, ev)
		return true, nil
	}})
	base := len(got)
	req := httptest.NewRequest(http.MethodPost, "/api/actions/accounts", nil)
	c4.audit(req, "actions.account.add", "acct-1", true, "added")
	c4.audit(req, "login", "admin", true, "ok")
	if len(got) != base+1 {
		t.Fatalf("audit evidence rows=%+v", got[base:])
	}
	last := got[len(got)-1]
	if last.Keyword != "evidence_event_written:actions_account_add" ||
		!strings.Contains(last.Value, "ok=true") || !strings.Contains(last.RowID, "actions:actions.account.add:acct-1:") {
		t.Fatalf("audit evidence=%+v", last)
	}
}

func TestDashEvidenceNilAndExactBoundaries(t *testing.T) {
	var nilCollector *Collector
	nilCollector.recordEvidence("row", "suffix", "v", nil) // must not panic
	var got []bridgedb.EvidenceEvent
	c := New(loadRouter(t, ""), Config{Version: "   ",
		EvidenceRecorder: func(_ context.Context, ev bridgedb.EvidenceEvent) (bool, error) {
			got = append(got, ev)
			return true, nil
		}})
	base := len(got)
	c.recordEvidence("exact", "suffix", strings.Repeat("a", 512), nil)
	c.recordEvidence("over", "suffix", strings.Repeat("b", 513), nil)
	if len(got) != base+2 || len(got[base].Value) != 512 || len(got[base+1].Value) != 512 {
		t.Fatalf("boundary values=%+v", got[base:])
	}
	if got[base].Revision != "dash" {
		t.Fatalf("whitespace version revision=%q want dash", got[base].Revision)
	}
	// Empty lister result encodes evidence as [], never null.
	c2 := New(loadRouter(t, ""), Config{EvidenceLister: func(context.Context, int) ([]bridgedb.EvidenceEvent, error) {
		return nil, nil
	}})
	rec := httptest.NewRecorder()
	c2.handleEvidenceEvents(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events", nil))
	if !strings.Contains(rec.Body.String(), `"evidence":[]`) {
		t.Fatalf("empty evidence encoding=%s", rec.Body)
	}
	// Socket-only collector: startup self-report stays off (passive).
	dir := t.TempDir()
	c3 := New(loadRouter(t, ""), Config{BridgeDBSocket: filepath.Join(dir, "state.sock"),
		BridgeDBPath: filepath.Join(dir, "bridge.db"), DashPassword: "pw"})
	_ = c3
	if _, err := os.Stat(filepath.Join(dir, "bridge.db")); !os.IsNotExist(err) {
		t.Fatalf("socket-only startup wrote DB: %v", err)
	}
}

func TestDashEvidenceHandleLimitAndStoreFailure(t *testing.T) {
	var limits []int
	c := New(loadRouter(t, ""), Config{EvidenceLister: func(_ context.Context, limit int) ([]bridgedb.EvidenceEvent, error) {
		limits = append(limits, limit)
		return []bridgedb.EvidenceEvent{{RowID: "a", Keyword: "k1"}, {RowID: "b", Keyword: "k2"}}, nil
	}})
	for _, q := range []string{"limit=1", "limit=200", "limit=201", "limit=0", "limit=-3", ""} {
		rec := httptest.NewRecorder()
		c.handleEvidenceEvents(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events?"+q, nil))
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "证据命中 2 条") {
			t.Fatalf("%s=%d %s", q, rec.Code, rec.Body)
		}
	}
	want := []int{1, 200, 20, 20, 20, 20}
	if len(limits) != len(want) {
		t.Fatalf("limits=%v", limits)
	}
	for i := range want {
		if limits[i] != want[i] {
			t.Fatalf("limits=%v want %v", limits, want)
		}
	}
	// EvidenceDBPath is a directory: store open fails, handle 503, record no panic.
	dir := t.TempDir()
	c2 := &Collector{cfg: Config{EvidenceDBPath: dir}}
	rec := httptest.NewRecorder()
	c2.handleEvidenceEvents(rec, httptest.NewRequest(http.MethodGet, "/api/evidence-events", nil))
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "证据故障") {
		t.Fatalf("dir db handle=%d %s", rec.Code, rec.Body)
	}
	c2.recordEvidence("row", "suffix", "v", nil)
	// Recorder error is swallowed (best-effort), never panics.
	c3 := New(loadRouter(t, ""), Config{EvidenceRecorder: func(context.Context, bridgedb.EvidenceEvent) (bool, error) {
		return false, context.DeadlineExceeded
	}})
	c3.recordEvidence("row", "suffix", "v", nil)
}
