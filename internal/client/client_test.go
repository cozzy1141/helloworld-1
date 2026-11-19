package client

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSignPathStripsBasePrefix(t *testing.T) {
	cases := []struct {
		name string
		base string
		path string
		want string
	}{
		{"无前缀", "https://host:7860", "/v1/exec", "/v1/exec"},
		{"根前缀", "https://host/", "/v1/exec", "/v1/exec"},
		{"gradio 前缀", "https://host/gradio", "/gradio/v1/exec", "/v1/exec"},
		{"gradio 尾斜杠", "https://host/gradio/", "/gradio/v1/session", "/v1/session"},
		{"多级前缀", "https://host/a/b", "/a/b/v1/exec", "/v1/exec"},
		{"路径不匹配前缀", "https://host/gradio", "/v1/exec", "/v1/exec"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			cl := New(Backend{URL: c.base, Token: "x"})
			got := cl.signPath(c.path)
			if got != c.want {
				t.Fatalf("signPath(%q) base=%q = %q, want %q", c.path, c.base, got, c.want)
			}
		})
	}
}

// 非 200 时错误信息应带上状态码，而不是 JSON 解码报错。
func TestHealthReportsHTTPStatus(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "page not found", http.StatusNotFound)
	}))
	defer srv.Close()

	h := New(Backend{URL: srv.URL, Token: "x"}).Health(context.Background())
	if h.OK {
		t.Fatal("404 不应判为健康")
	}
	if !strings.Contains(h.ErrText, "http 404") {
		t.Fatalf("错误信息缺少状态码: %q", h.ErrText)
	}
}

func TestHealthOK(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"name":"n","active":1,"max_jobs":4,"sessions":2,"max_sessions":6}`))
	}))
	defer srv.Close()

	h := New(Backend{URL: srv.URL, Token: "x"}).Health(context.Background())
	if !h.OK || h.Name != "n" {
		t.Fatalf("health 解析错误: %+v", h)
	}
	if h.Active != 1 || h.MaxJobs != 4 || h.Sessions != 2 || h.MaxSessions != 6 {
		t.Fatalf("容量字段丢失: %+v", h)
	}
}
