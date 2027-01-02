package dash

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// dash-broker-memory-opt red tests (S1/S3/S4/S5/S8 dash /metrics).
// then_hash=815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c

func redMemOptDashGet(t *testing.T, h http.Handler, path string,
	setup func(*http.Request)) (int, map[string]any, string, http.Header) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if setup != nil {
		setup(req)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var m map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &m)
	return rec.Code, m, rec.Body.String(), rec.Header()
}

func TestMemOptRedS1S4S8DashMetricsRealMemory(t *testing.T) {
	h := New(nil, Config{}).Handler("")
	for _, path := range []string{"/metrics", "/dash/metrics"} {
		code, m, body, hdr := redMemOptDashGet(t, h, path, nil)
		if code != http.StatusOK {
			t.Fatalf("%s = %d body=%s", path, code, body)
		}
		if ct := hdr.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Fatalf("%s Content-Type = %q, want application/json", path, ct)
		}
		if cc := hdr.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("%s Cache-Control = %q, want no-store", path, cc)
		}
		if !strings.Contains(body, "memory_snapshot") {
			t.Fatalf("%s missing true-row keyword memory_snapshot: %s", path, body)
		}
		if m["name"] != "dash" {
			t.Fatalf("%s name = %v, want dash", path, m["name"])
		}
		for _, k := range []string{"uptime_s", "rev", "memory_snapshot"} {
			if _, ok := m[k]; !ok {
				t.Fatalf("%s missing %q: %v", path, k, m)
			}
		}
		mem, ok := m["memory_snapshot"].(map[string]any)
		if !ok {
			t.Fatalf("%s memory_snapshot not object: %v", path, m)
		}
		for _, k := range []string{
			"rss_mb", "heap_alloc_bytes", "heap_sys_bytes",
			"gomemlimit_bytes", "gogc_percent", "cgroup_readable",
		} {
			if _, ok := mem[k]; !ok {
				t.Fatalf("%s memory_snapshot missing %q: %v", path, k, mem)
			}
		}
		if mem["heap_alloc_bytes"].(float64) <= 0 {
			t.Fatalf("%s heap_alloc_bytes = %v, must be real non-zero",
				path, mem["heap_alloc_bytes"])
		}
		if mem["rss_mb"].(float64) == 0 {
			t.Fatalf("%s rss_mb = 0 is fake-zero presentation (S8)", path)
		}
		if _, ok := mem["cgroup_path"]; ok {
			t.Fatalf("%s memory_snapshot must not leak cgroup_path: %v", path, mem)
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/metrics", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /metrics = %d, want 405", rec.Code)
	}
}

// S3 error / S5 regression: /metrics stays inside auth+passwordGate (401, no
// leak); healthz remains the liveness exemption.
func TestMemOptRedS3S5DashMetricsAuthAndHealthz(t *testing.T) {
	h := New(nil, Config{}).Handler("user:pass")
	code, _, body, _ := redMemOptDashGet(t, h, "/metrics", nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /metrics = %d, want 401", code)
	}
	if strings.Contains(body, "memory_snapshot") || strings.Contains(body, "gomemlimit") {
		t.Fatalf("unauthenticated /metrics leaks memory numbers: %s", body)
	}
	code, m, _, _ := redMemOptDashGet(t, h, "/metrics", func(r *http.Request) {
		r.SetBasicAuth("user", "pass")
	})
	if code != http.StatusOK || m["name"] != "dash" {
		t.Fatalf("authenticated /metrics = %d %v", code, m)
	}

	gated := (&Collector{cfg: Config{DashPassword: "s3cret-pw"}}).Handler("")
	code, _, body, _ = redMemOptDashGet(t, gated, "/metrics", nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("password-gated /metrics = %d, want 401", code)
	}
	if strings.Contains(body, "memory_snapshot") || strings.Contains(body, "gomemlimit") {
		t.Fatalf("password-gated /metrics leaks: %s", body)
	}
	rec := httptest.NewRecorder()
	gated.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("healthz behind gate = %d, want 200", rec.Code)
	}
}
