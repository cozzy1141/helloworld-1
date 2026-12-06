package relay

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestRegisterPathAliasRoutes 别名 register-<provider> 与默认路径同路由：
// 非 WS 请求不应是 404（进了 handleRegister 的 upgrade 失败），未知路径仍 404。
func TestRegisterPathAliasRoutes(t *testing.T) {
	rs := New(Config{
		Token:    strings.Repeat("a", 32),
		Backends: []string{"prized"},
		RegisterPaths: []string{"/v1/tunnel/register-prized", "/v1/tunnel/register", "/v1/tunnel/register",
			"/bad/path", "/v1/tunnel/register-"},
	})
	srv := httptest.NewServer(rs.Handler())
	t.Cleanup(srv.Close)
	for _, path := range []string{"/v1/tunnel/register", "/v1/tunnel/register-prized"} {
		resp, err := http.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode == http.StatusNotFound {
			t.Fatalf("%s 应已注册（非 404），得到 404", path)
		}
	}
	resp, err := http.Get(srv.URL + "/v1/tunnel/register-other")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("未声明的别名应 404，得到 %d", resp.StatusCode)
	}
	if !validRegisterPath("/v1/tunnel/register-prized") || validRegisterPath("/v1/tunnel/register-") ||
		validRegisterPath("/v1/tunnel/register/{x}") || validRegisterPath("/v1/tunnel/register/") {
		t.Fatal("validRegisterPath 口径错误")
	}
}
