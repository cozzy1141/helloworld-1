package dash

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// dash-broker-memory-opt ③ S1/S3/S4/S6/S8: dash /metrics 挂 Handler
// 后缀路由，天然过 auth + passwordGate（公网隧道面不裸奔，不学 relay
// 免签）；memory_snapshot 真实非假 0，gomemlimit_bytes/gogc_percent
// 为①的读回面。S6 behavior 以端点响应文本断言代 snapshot/Playwright
// （本件无新页面；概览渲染回归由既有页面测 + 部署后探针承担）。

func dashMetricsBody(t *testing.T, h http.Handler, path string, setup func(*http.Request)) (int, map[string]any, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if setup != nil {
		setup(req)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var m map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &m)
	return rec.Code, m, rec.Body.String()
}

func TestDashMetricsEndpoint(t *testing.T) {
	h := New(nil, Config{}).Handler("")
	for _, path := range []string{"/metrics", "/dash/metrics"} {
		code, m, body := dashMetricsBody(t, h, path, nil)
		if code != http.StatusOK {
			t.Fatalf("%s = %d body=%s", path, code, body)
		}
		if m["name"] != "dash" {
			t.Fatalf("%s name = %v, want dash", path, m["name"])
		}
		for _, k := range []string{"uptime_s", "rev", "state_pushes", "memory_snapshot"} {
			if _, ok := m[k]; !ok {
				t.Fatalf("%s missing %q: %v", path, k, m)
			}
		}
		mem, ok := m["memory_snapshot"].(map[string]any)
		if !ok {
			t.Fatalf("%s memory_snapshot not object: %v", path, m)
		}
		for _, k := range []string{"rss_mb", "heap_alloc_bytes", "heap_sys_bytes", "gomemlimit_bytes", "gogc_percent", "cgroup_readable"} {
			if _, ok := mem[k]; !ok {
				t.Fatalf("%s memory_snapshot missing %q: %v", path, k, mem)
			}
		}
		if mem["heap_alloc_bytes"].(float64) <= 0 {
			t.Fatalf("%s heap_alloc_bytes = %v, must be real non-zero", path, mem["heap_alloc_bytes"])
		}
		if mem["rss_mb"].(float64) == 0 {
			t.Fatalf("%s rss_mb = 0 is fake-zero presentation (S8)", path)
		}
		if _, ok := mem["cgroup_path"]; ok {
			t.Fatalf("%s memory_snapshot must not leak cgroup_path", path)
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/metrics", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /metrics = %d, want 405", rec.Code)
	}
}

// S3 error: auth 与 passwordGate 都拦 /metrics，未认证不泄漏内存数字。
func TestDashMetricsBehindAuthAndPasswordGate(t *testing.T) {
	h := New(nil, Config{}).Handler("user:pass")
	code, _, body := dashMetricsBody(t, h, "/metrics", nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /metrics = %d, want 401", code)
	}
	if strings.Contains(body, "memory_snapshot") || strings.Contains(body, "gomemlimit") {
		t.Fatalf("unauthenticated /metrics leaks memory numbers: %s", body)
	}
	code, m, _ := dashMetricsBody(t, h, "/metrics", func(r *http.Request) {
		r.SetBasicAuth("user", "pass")
	})
	if code != http.StatusOK || m["name"] != "dash" {
		t.Fatalf("authenticated /metrics = %d %v", code, m)
	}

	gated := (&Collector{cfg: Config{DashPassword: "s3cret-pw"}}).Handler("")
	code, _, body = dashMetricsBody(t, gated, "/metrics", nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("password-gated /metrics = %d, want 401", code)
	}
	if strings.Contains(body, "memory_snapshot") {
		t.Fatalf("password-gated /metrics leaks: %s", body)
	}
	// S5 regression: healthz 仍豁免探针。
	rec := httptest.NewRecorder()
	gated.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("healthz behind gate = %d, want 200", rec.Code)
	}
}
