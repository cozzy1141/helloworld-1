package dash

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func shareTestCollector(t *testing.T) (*Collector, http.Handler) {
	t.Helper()
	col, _, dir := newTestCollector(t)
	evPath := filepath.Join(dir, "sessions.jsonl")
	events := "{\"ts\":1000,\"id\":\"s1\",\"kind\":\"START\"}\n" +
		"{\"ts\":1001,\"id\":\"s1\",\"kind\":\"ROUTE\",\"backend\":\"agent-b\"}\n" +
		"{\"ts\":1002,\"id\":\"s1\",\"kind\":\"END\",\"code\":0}\n"
	if err := os.WriteFile(evPath, []byte(events), 0o644); err != nil {
		t.Fatal(err)
	}
	col.cfg.SessionEventsPath = evPath
	col.Refresh(context.Background())
	return col, col.Handler("")
}

func TestShareBundleUnauthorized401(t *testing.T) {
	_, h := shareTestCollector(t)
	// 未授权/错误密码一律 401，且响应体不得泄露任何会话内容（事件、后端名、bundle 字段）。
	leakMarkers := []string{"agent-b", `"events"`, `"session"`, "START", "ROUTE"}
	for _, tc := range []struct{ path, user, pass string }{
		{"/api/sessions/s1/share-bundle", "", ""},
		{"/api/sessions/s1/share-bundle", "view", "wrong"},
		{"/api/share/s1", "", ""},
		{"/api/share/s1", "view", "wrong"},
	} {
		w := doReq(h, "GET", tc.path, tc.user, tc.pass, "")
		if w.Code != 401 {
			t.Fatalf("%s 未授权应 401, got %d: %s", tc.path, w.Code, w.Body.String())
		}
		for _, m := range leakMarkers {
			if strings.Contains(w.Body.String(), m) {
				t.Fatalf("%s 401 响应泄露会话内容标记 %q: %s", tc.path, m, w.Body.String())
			}
		}
		if cd := w.Header().Get("Content-Disposition"); cd != "" {
			t.Fatalf("%s 401 不应带下载头, got %q", tc.path, cd)
		}
	}
}

// singleAuth 链（无 AdminStore、仅 Handler("user:pass")）下 share 端点同样必须 401 不泄露，
// 正确凭据可正常下载与取元数据。
func TestShareBundleSingleAuth401NoLeak(t *testing.T) {
	_, _, dir := newTestCollector(t)
	evPath := filepath.Join(dir, "sessions.jsonl")
	events := "{\"ts\":1000,\"id\":\"s1\",\"kind\":\"START\"}\n" +
		"{\"ts\":1001,\"id\":\"s1\",\"kind\":\"ROUTE\",\"backend\":\"agent-b\"}\n"
	if err := os.WriteFile(evPath, []byte(events), 0o644); err != nil {
		t.Fatal(err)
	}
	col := New(loadRouter(t, ""), Config{SessionEventsPath: evPath})
	col.Refresh(context.Background())
	h := col.Handler("solo:secret")
	for _, tc := range []struct{ path, user, pass string }{
		{"/api/sessions/s1/share-bundle", "", ""},
		{"/api/sessions/s1/share-bundle", "solo", "wrong"},
		{"/api/share/s1", "", ""},
		{"/api/share/s1", "solo", "wrong"},
	} {
		w := doReq(h, "GET", tc.path, tc.user, tc.pass, "")
		if w.Code != 401 {
			t.Fatalf("singleAuth %s 应 401, got %d: %s", tc.path, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "agent-b") || strings.Contains(w.Body.String(), `"events"`) {
			t.Fatalf("singleAuth %s 401 泄露会话内容: %s", tc.path, w.Body.String())
		}
	}
	if w := doReq(h, "GET", "/api/sessions/s1/share-bundle", "solo", "secret", ""); w.Code != 200 {
		t.Fatalf("singleAuth 正确凭据下载应 200, got %d: %s", w.Code, w.Body.String())
	}
	if w := doReq(h, "GET", "/api/share/s1", "solo", "secret", ""); w.Code != 200 {
		t.Fatalf("singleAuth 正确凭据元数据应 200, got %d: %s", w.Code, w.Body.String())
	}
}

func TestShareBundleDownloadHeadersAndFilename(t *testing.T) {
	_, h := shareTestCollector(t)
	// viewer 只读账号也可下载（与 /api/sessions 同口径）。
	w := doReq(h, "GET", "/api/sessions/s1/share-bundle", "view", "vpw", "")
	if w.Code != 200 {
		t.Fatalf("下载应 200, got %d: %s", w.Code, w.Body.String())
	}
	if cd := w.Header().Get("Content-Disposition"); cd != `attachment; filename="share-bundle-s1.json"` {
		t.Fatalf("Content-Disposition 异常: %q", cd)
	}
	if ct := w.Header().Get("Content-Type"); ct != shareBundleContentType {
		t.Fatalf("Content-Type 异常: %q", ct)
	}
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control 异常: %q", cc)
	}
	var b shareBundle
	if err := json.Unmarshal(w.Body.Bytes(), &b); err != nil {
		t.Fatalf("bundle 非 JSON: %v", err)
	}
	if !b.OK || b.Kind != "share-bundle" || b.Version != shareBundleVersion || b.Session.ID != "s1" || len(b.Events) == 0 {
		t.Fatalf("bundle 内容异常: %+v", b)
	}
	// 反代前缀（/dash/api/...）下后缀路由仍工作。
	w = doReq(h, "GET", "/dash/api/sessions/s1/share-bundle", "view", "vpw", "")
	if w.Code != 200 {
		t.Fatalf("带前缀下载应 200, got %d", w.Code)
	}
}

func TestShareBundleNotFound404AndDisabled500(t *testing.T) {
	_, h := shareTestCollector(t)
	w := doReq(h, "GET", "/api/sessions/nope/share-bundle", "view", "vpw", "")
	if w.Code != 404 || !strings.Contains(w.Body.String(), "session not found") {
		t.Fatalf("不存在会话应 404, got %d: %s", w.Code, w.Body.String())
	}
	w = doReq(h, "GET", "/api/share/nope", "view", "vpw", "")
	if w.Code != 404 {
		t.Fatalf("不存在分享应 404, got %d: %s", w.Code, w.Body.String())
	}
	// 404 错误体不得回显请求方给的 id（只回静态文案，前端按 ok:false/error 解析不受影响）。
	w = doReq(h, "GET", "/api/sessions/nope-secret-marker/share-bundle", "view", "vpw", "")
	if w.Code != 404 || strings.Contains(w.Body.String(), "nope-secret-marker") {
		t.Fatalf("404 不应回显 id, got %d: %s", w.Code, w.Body.String())
	}
	w = doReq(h, "GET", "/api/share/nope-secret-marker", "view", "vpw", "")
	if w.Code != 404 || strings.Contains(w.Body.String(), "nope-secret-marker") {
		t.Fatalf("元数据 404 不应回显 id, got %d: %s", w.Code, w.Body.String())
	}
	// 未启用会话功能（SessionEventsPath 为空）→ 500（现有错误契约口径），两端点一致且前端可解析。
	col, _, _ := newTestCollector(t)
	h2 := col.Handler("")
	for _, path := range []string{"/api/sessions/s1/share-bundle", "/api/share/s1"} {
		w = doReq(h2, "GET", path, "view", "vpw", "")
		if w.Code != 500 {
			t.Fatalf("%s 功能未启用应 500, got %d: %s", path, w.Code, w.Body.String())
		}
		var e struct {
			OK    bool   `json:"ok"`
			Error string `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &e); err != nil || e.OK || e.Error == "" {
			t.Fatalf("%s 500 错误契约异常: err=%v body=%s", path, err, w.Body.String())
		}
	}
	// 方法不符 → 405。
	_, h3 := shareTestCollector(t)
	w = doReq(h3, "POST", "/api/sessions/s1/share-bundle", "admin", "apw", `{}`)
	if w.Code != 405 {
		t.Fatalf("POST 应 405, got %d", w.Code)
	}
}

func TestShareMetadata(t *testing.T) {
	_, h := shareTestCollector(t)
	w := doReq(h, "GET", "/api/share/s1", "view", "vpw", "")
	if w.Code != 200 {
		t.Fatalf("元数据应 200, got %d: %s", w.Code, w.Body.String())
	}
	var resp struct {
		OK    bool `json:"ok"`
		Share struct {
			SessionID string `json:"session_id"`
			Filename  string `json:"filename"`
			BundleURL string `json:"bundle_url"`
		} `json:"share"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.OK || resp.Share.SessionID != "s1" || resp.Share.Filename != "share-bundle-s1.json" ||
		resp.Share.BundleURL != "api/sessions/s1/share-bundle" {
		t.Fatalf("元数据异常: %+v", resp.Share)
	}
}

func TestShareBundleFilenameSanitize(t *testing.T) {
	cases := map[string]string{
		"s1":          "share-bundle-s1.json",
		"":            "share-bundle-session.json",
		"a/b c":       "share-bundle-a-b-c.json",
		"../x":        "share-bundle-x.json",
		"☃snow":       "share-bundle-snow.json",
		`a"b`:         "share-bundle-a-b.json",
		`a\b`:         "share-bundle-a-b.json",
		"a\r\nb":      "share-bundle-a--b.json",
		"a:b*c?d;e,f": "share-bundle-a-b-c-d-e-f.json",
		"..hidden..":  "share-bundle-hidden.json",
		"a%20b":       "share-bundle-a-20b.json",
	}
	for in, want := range cases {
		got := shareBundleFilename(in)
		if got != want {
			t.Errorf("shareBundleFilename(%q)=%q, want %q", in, got, want)
		}
		// 文件名将进 Content-Disposition：只允许 [A-Za-z0-9._-] 与固定前后缀，
		// 不得出现引号/反斜杠/CR/LF/空格/斜杠等可拆头或拆路径字符。
		for _, r := range got {
			ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-'
			if !ok {
				t.Errorf("shareBundleFilename(%q)=%q 含不安全字符 %q", in, got, r)
			}
		}
	}
	long := shareBundleFilename(strings.Repeat("a", 200))
	if strings.ContainsAny(long, "/\" ") || len(long) > len("share-bundle-.json")+80 {
		t.Errorf("超长文件名异常: %q len=%d", long, len(long))
	}
}

func TestSharePathParsing(t *testing.T) {
	if id, ok := shareBundleSessionID("/dash/api/sessions/s1/share-bundle"); !ok || id != "s1" {
		t.Fatalf("前缀解析异常: %q %v", id, ok)
	}
	if _, ok := shareBundleSessionID("/api/sessions/share-bundle"); ok {
		t.Fatal("空 id 不应解析成功")
	}
	if id, ok := shareSessionID("/api/share/s1"); !ok || id != "s1" {
		t.Fatalf("share 解析异常: %q %v", id, ok)
	}
}

func TestPageHasShareBundleUI(t *testing.T) {
	for _, want := range []string{
		`id="share"`, `share-full`, `id="shareBox"`,
		`data-share`, `data-share-download`,
		`function downloadBlob`, `URL.createObjectURL`, `URL.revokeObjectURL`,
		`api/share/`, `/share-bundle`, `Content-Disposition`,
	} {
		if !strings.Contains(Page, want) {
			t.Errorf("Page 缺少分享页标记 %q", want)
		}
	}
}
