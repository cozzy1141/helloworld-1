package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/stickland1101/bridge/internal/execcap"
)

// /v1/health 必须自报完整 capability（execcap.Local），控制面
// client.Health.Capability() 据此匹配；只报 os 时 shell/path_style 等
// 全 unknown，Windows 执行端无法与 POSIX 任务区分（unicom 启用门 G1）。
func TestHealthReportsLocalCapability(t *testing.T) {
	t.Setenv("BRIDGE_ENV_TYPE", "resident")
	srv := New(Config{Token: "0123456789abcdef0123456789abcdef", MaxJobs: 1})
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	resp, err := http.Get(ts.URL + "/v1/health")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var m map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
		t.Fatal(err)
	}
	want := execcap.Local()
	for k, v := range map[string]string{
		"os": want.OS, "arch": want.Arch, "shell": want.Shell,
		"path_style": want.PathStyle, "process_model": want.ProcessModel,
		"service_manager": want.ServiceManager, "env_type": want.EnvType,
	} {
		if m[k] != v {
			t.Fatalf("health[%q]=%v want %q (full=%v)", k, m[k], v, m)
		}
	}
	var gotSignals []string
	raw, _ := json.Marshal(m["signals"])
	if err := json.Unmarshal(raw, &gotSignals); err != nil {
		t.Fatalf("signals decode: %v (%v)", err, m["signals"])
	}
	if !reflect.DeepEqual(gotSignals, want.Signals) {
		t.Fatalf("health signals=%v want %v", gotSignals, want.Signals)
	}
	if want.OS == "" || want.Shell == "" || want.PathStyle == "" {
		t.Fatalf("Local() incomplete on this platform: %+v", want)
	}
}
