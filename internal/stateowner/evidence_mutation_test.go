//go:build unix

package stateowner

// Mutation-strengthening assertions for /v1/evidence-event edges.

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func TestOwnerEvidenceEventHTTPEdges(t *testing.T) {
	st, err := bridgedb.Open(context.Background(), bridgedb.Options{
		Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	h := &ownerHandler{store: st, writer: make(chan struct{}, 1)}
	do := func(method, target, body, ctype string) int {
		req := httptest.NewRequest(method, target, strings.NewReader(body))
		if ctype != "" {
			req.Header.Set("Content-Type", ctype)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	valid := `{"row_id":"r","keyword":"evidence_event_written:x","value":"v","component":"dash","revision":"rev"}`
	if code := do(http.MethodPost, "/v1/evidence-event", valid, "application/json"); code != http.StatusOK {
		t.Fatalf("valid POST=%d", code)
	}
	if code := do(http.MethodPost, "/v1/evidence-event", valid, "application/json; charset=utf-8"); code != http.StatusUnsupportedMediaType {
		t.Fatalf("json charset POST=%d want strict 415", code)
	}
	if code := do(http.MethodPost, "/v1/evidence-event", valid, "text/plain"); code != http.StatusUnsupportedMediaType {
		t.Fatalf("wrong ctype=%d", code)
	}
	if code := do(http.MethodPost, "/v1/evidence-event?x=1", valid, "application/json"); code != http.StatusBadRequest {
		t.Fatalf("query POST=%d", code)
	}
	if code := do(http.MethodPost, "/v1/evidence-event", "{bad", "application/json"); code != http.StatusBadRequest {
		t.Fatalf("bad json=%d", code)
	}
	if code := do(http.MethodPost, "/v1/evidence-event", `{"row_id":""}`, "application/json"); code != http.StatusBadRequest {
		t.Fatalf("invalid event=%d", code)
	}
	for _, q := range []string{"limit=0", "limit=201", "limit=abc", "limit=-1", "bogus=1"} {
		if code := do(http.MethodGet, "/v1/evidence-event?"+q, "", ""); code != http.StatusBadRequest {
			t.Fatalf("GET %s=%d want 400", q, code)
		}
	}
	if code := do(http.MethodGet, "/v1/evidence-event?limit=1", "", ""); code != http.StatusOK {
		t.Fatalf("limit 1=%d", code)
	}
	if code := do(http.MethodGet, "/v1/evidence-event?limit=1&limit=2", "", ""); code != http.StatusOK {
		t.Fatalf("duplicate limit first-wins=%d", code)
	}
	if code := do(http.MethodGet, "/v1/evidence-event?limit=200", "", ""); code != http.StatusOK {
		t.Fatalf("limit 200=%d", code)
	}
	if code := do(http.MethodDelete, "/v1/evidence-event", "", ""); code != http.StatusMethodNotAllowed {
		t.Fatalf("DELETE=%d", code)
	}
}

func TestOwnerEvidenceClientOversizeRejected(t *testing.T) {
	dir := testOwnerSocketDir(t)
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	c, _ := startOwner(t, filepath.Join(dir, "owner.sock"), filepath.Join(dir, "state.db"))
	big := bridgedb.EvidenceEvent{RowID: "r", Keyword: "k", Value: strings.Repeat("v", 70000),
		Component: "dash", Revision: "rev"}
	if _, err := c.RecordEvidenceEvent(context.Background(), big); err == nil {
		t.Fatal("oversize evidence must be rejected")
	}
	if _, err := c.ListEvidenceEvents(context.Background(), -1); err == nil {
		t.Fatal("negative limit must be rejected")
	}
	if _, err := c.ListEvidenceEvents(context.Background(), 0); err != nil {
		t.Fatalf("zero limit means server default: %v", err)
	}
	if _, err := c.ListEvidenceEvents(context.Background(), 201); err == nil {
		t.Fatal("limit 201 must be rejected client-side")
	}
}

func TestOwnerClientOversizeRejectedBeforeDial(t *testing.T) {
	dir := testOwnerSocketDir(t)
	c := NewClient(filepath.Join(dir, "dead.sock"))
	big := bridgedb.EvidenceEvent{RowID: "r", Keyword: "k", Value: strings.Repeat("v", 70000),
		Component: "dash", Revision: "rev"}
	if _, err := c.RecordEvidenceEvent(context.Background(), big); err != bridgedb.ErrInvalid {
		t.Fatalf("oversize evidence err=%v want ErrInvalid before dial", err)
	}
	if _, err := c.RecordDeployCanary(context.Background(), bridgedb.DeployCanaryResult{
		RunID: strings.Repeat("r", 70000)}); err != bridgedb.ErrInvalid {
		t.Fatalf("oversize canary err=%v want ErrInvalid before dial", err)
	}
}

func TestOwnerEvidenceStoreErrorAndClientLimits(t *testing.T) {
	st, err := bridgedb.Open(context.Background(), bridgedb.Options{
		Path: filepath.Join(t.TempDir(), "bridge.db"), NoRegister: true})
	if err != nil {
		t.Fatal(err)
	}
	h := &ownerHandler{store: st, writer: make(chan struct{}, 1)}
	_ = st.Close()
	req := httptest.NewRequest(http.MethodGet, "/v1/evidence-event?limit=1", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("closed store GET=%d want 503", rec.Code)
	}
	dir := testOwnerSocketDir(t)
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	c, _ := startOwner(t, filepath.Join(dir, "owner.sock"), filepath.Join(dir, "state.db"))
	if _, err := c.ListEvidenceEvents(context.Background(), 200); err != nil {
		t.Fatalf("client limit 200: %v", err)
	}
	ev := bridgedb.EvidenceEvent{RowID: "dup", Keyword: "evidence_event_written:x",
		Value: "v", Component: "dash", Revision: "rev"}
	ins, err := c.RecordEvidenceEvent(context.Background(), ev)
	if err != nil || !ins {
		t.Fatalf("first=%v,%v", ins, err)
	}
	ins, err = c.RecordEvidenceEvent(context.Background(), ev)
	if err != nil || ins {
		t.Fatalf("dup=%v,%v want false,nil", ins, err)
	}
}
