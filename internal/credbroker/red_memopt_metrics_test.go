package credbroker

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// dash-broker-memory-opt red tests (S1/S4/S5/S7/S8 broker /metrics).
// then_hash=815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c

func redMemOptMetricsStore(t *testing.T) *Store {
	t.Helper()
	live := redMemOptCap("metrics-live",
		redMemOptNow.Add(time.Hour), redMemOptNow.Add(7*time.Hour), StatusActive, time.Time{})
	old := redMemOptCap("metrics-old",
		redMemOptNow.Add(-30*24*time.Hour), redMemOptNow.Add(-29*24*time.Hour),
		StatusActive, time.Time{})
	s := redMemOptStore(t, live, old)
	if n, err := s.Prune(); err != nil || n != 1 {
		t.Fatalf("setup Prune = (%d,%v), want (1,nil)", n, err)
	}
	return s
}

func TestMemOptRedS1S4S8BrokerAdminMetricsRealMemory(t *testing.T) {
	srv := &Server{Store: redMemOptMetricsStore(t)}
	rec := httptest.NewRecorder()
	srv.AdminHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("admin /metrics = %d body=%s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	body := rec.Body.String()
	if !strings.Contains(body, "memory_snapshot") {
		t.Fatalf("metrics body missing true-row keyword memory_snapshot: %s", body)
	}
	var m map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("metrics not JSON: %v", err)
	}
	if m["name"] != "cred-broker" {
		t.Fatalf("name = %v, want cred-broker", m["name"])
	}
	if _, ok := m["uptime_s"]; !ok {
		t.Fatalf("missing uptime_s: %v", m)
	}
	if m["caps_total"] != float64(1) || m["caps_pruned_total"] != float64(1) {
		t.Fatalf("caps_total=%v caps_pruned_total=%v, want 1/1 (no fake live residue)",
			m["caps_total"], m["caps_pruned_total"])
	}
	mem, ok := m["memory_snapshot"].(map[string]any)
	if !ok {
		t.Fatalf("memory_snapshot missing/not object: %v", m)
	}
	for _, k := range []string{
		"rss_mb", "heap_alloc_bytes", "heap_sys_bytes",
		"gomemlimit_bytes", "gogc_percent", "cgroup_readable",
	} {
		if _, ok := mem[k]; !ok {
			t.Fatalf("memory_snapshot missing %q: %v", k, mem)
		}
	}
	if mem["heap_alloc_bytes"].(float64) <= 0 {
		t.Fatalf("heap_alloc_bytes = %v, must be real non-zero measurement",
			mem["heap_alloc_bytes"])
	}
	if mem["rss_mb"].(float64) == 0 {
		t.Fatalf("rss_mb = 0 is fake-zero presentation (S8), want real or -1")
	}
	if _, ok := mem["cgroup_path"]; ok {
		t.Fatalf("memory_snapshot must not leak cgroup_path: %v", mem)
	}

	// S8 empty/zero-prune expectation remains a neutral numeric 0, not error.
	emptySrv := &Server{Store: redMemOptStore(t)}
	rec = httptest.NewRecorder()
	emptySrv.AdminHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("empty-store admin /metrics = %d, want neutral 200", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &m); err != nil {
		t.Fatalf("empty metrics not JSON: %v", err)
	}
	if m["caps_total"] != float64(0) || m["caps_pruned_total"] != float64(0) {
		t.Fatalf("empty store caps_total=%v caps_pruned_total=%v, want 0/0",
			m["caps_total"], m["caps_pruned_total"])
	}
	if _, hasErr := m["error"]; hasErr {
		t.Fatalf("expected no-data state must be neutral numeric, no error field: %v", m)
	}
}

func TestMemOptRedS3BrokerMetricsMethodAndDataPlaneIsolation(t *testing.T) {
	srv := &Server{Store: redMemOptMetricsStore(t)}
	rec := httptest.NewRecorder()
	srv.AdminHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/metrics", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST admin /metrics = %d, want 405", rec.Code)
	}

	for _, path := range []string{"/metrics", DataPathPrefix + "/metrics"} {
		rec = httptest.NewRecorder()
		srv.DataHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("data %s = %d, want 404", path, rec.Code)
		}
		body := rec.Body.String()
		if strings.Contains(body, "memory_snapshot") || strings.Contains(body, "gomemlimit") {
			t.Fatalf("data %s leaks memory numbers: %s", path, body)
		}
	}
}
