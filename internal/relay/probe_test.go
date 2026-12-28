package relay

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 生产探针口冻结场景：GET /v1/probe 只读返回 marker_applied/first_frame/
// agents/frames/df/流量/enable/prune/growth + healthy/fatal/版本/时间戳，
// 无写副作用、无密钥值；未知量为 null 不填 0。
func TestProbeEndpointFields(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "marker.json")
	if err := os.WriteFile(marker, []byte(`{"applied":true,"reason":"enabled_evidence"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	traffic := filepath.Join(dir, "traffic.json")
	if err := os.WriteFile(traffic, []byte(`{"used_bytes":12345,"level":"ok"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_DASH_DB_READ_MARKER", marker)
	t.Setenv("BRIDGE_TRAFFIC_STATUS", traffic)
	t.Setenv("BRIDGE_VERSION_SHA", "abc1234")

	rs := New(Config{Token: "secret-token-value", Logf: func(string, ...any) {}})
	srv := httptest.NewServer(rs.Handler())
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/v1/probe")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("/v1/probe status=%d want 200", resp.StatusCode)
	}
	var doc map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"ok", "role", "ts_unix", "version_sha", "healthy",
		"fatal", "agents", "agents_zstd", "frames_in", "frames_out",
		"first_frame", "marker_applied", "df_avail_bytes", "df_total_bytes",
		"traffic_used_bytes", "enable", "prune", "growth"} {
		if _, ok := doc[k]; !ok {
			t.Fatalf("/v1/probe 缺字段 %q: %v", k, doc)
		}
	}
	if doc["marker_applied"] != true {
		t.Fatalf("marker_applied=%v want true", doc["marker_applied"])
	}
	if doc["traffic_used_bytes"] != float64(12345) {
		t.Fatalf("traffic_used_bytes=%v want 12345", doc["traffic_used_bytes"])
	}
	if doc["version_sha"] != "abc1234" {
		t.Fatalf("version_sha=%v", doc["version_sha"])
	}
	if doc["fatal"] != nil || doc["prune"] != nil || doc["growth"] != nil {
		t.Fatalf("未知量须 null 不填 0: fatal=%v prune=%v growth=%v",
			doc["fatal"], doc["prune"], doc["growth"])
	}
	if s, _ := json.Marshal(doc); len(s) == 0 || strings.Contains(string(s), "secret-token-value") {
		t.Fatalf("探针泄漏密钥值")
	}
	// 只读：POST 拒绝
	r2, err := http.Post(srv.URL+"/v1/probe", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer r2.Body.Close()
	if r2.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST /v1/probe status=%d want 405", r2.StatusCode)
	}
}
