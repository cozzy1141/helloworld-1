package client

import "testing"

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
