package dash

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/auth"
	"github.com/stickland1101/bridge/internal/proto"
	"github.com/stickland1101/bridge/internal/router"
)

const testToken = "dash-test-token"

// fakeBackend 模拟一个执行端：/v1/health 公开，/v1/sysinfo 需 HMAC。
// 用真实的 auth.Verify 校验签名，这样客户端签名逻辑一旦回退，测试就会红。
type fakeBackend struct {
	srv      *httptest.Server
	healthy  atomic.Bool
	calls    atomic.Int64 // sysinfo 被调用次数
	memAvail int64
}

func newFakeBackend(t *testing.T) *fakeBackend {
	t.Helper()
	f := &fakeBackend{memAvail: 512}
	f.healthy.Store(true)
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/health":
			if !f.healthy.Load() {
				http.Error(w, "down", http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"name":"fake","active":1,"max_jobs":4,
				"sessions":2,"max_sessions":6,"session_idle_s":2700,"session":true}`))
		case "/v1/sysinfo":
			f.calls.Add(1)
			if err := auth.Verify(testToken, r.Header.Get(auth.HeaderTs), r.Method, r.URL.Path,
				"", r.Header.Get(auth.HeaderSig), time.Now()); err != nil {
				http.Error(w, err.Error(), http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"name":"fake","host":"h","uptime_s":10,
				"load1":0.5,"cpu":2,"mem_total_mb":1024,"mem_avail_mb":` + itoa(f.memAvail) + `,
				"mem_used_pct":50,"swap_total_mb":100,"swap_used_mb":10,
				"disk_path":"/","disk_total_mb":1000,"disk_used_mb":100,"disk_used_pct":10,"procs":7}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

func itoa(v int64) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// loadRouter 用临时配置文件构造 router（router 只提供 Load，不导出构造函数）。
func loadRouter(t *testing.T, backends string) *router.Router {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "backends.json")
	if err := os.WriteFile(p, []byte(`{"health_ttl_s":1,"backends":[`+backends+`]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	rt, err := router.Load(p)
	if err != nil {
		t.Fatal(err)
	}
	return rt
}

func TestCheckOptions(t *testing.T) {
	cases := []struct {
		name string
		in   Options
		ok   bool
	}{
		{"回环无认证", Options{Listen: "127.0.0.1:8765"}, true},
		{"localhost 无认证", Options{Listen: "localhost:8765"}, true},
		{"IPv6 回环无认证", Options{Listen: "[::1]:8765"}, true},
		{"公网无认证", Options{Listen: "0.0.0.0:8765"}, false},
		{"公网 IP 无认证", Options{Listen: "188.239.22.114:8765"}, false},
		{"公网带认证", Options{Listen: "0.0.0.0:8765", Auth: "u:p"}, true},
		{"认证格式错误", Options{Listen: "127.0.0.1:1", Auth: "nopass"}, false},
		{"监听地址非法", Options{Listen: "8765"}, false},
		{"空地址", Options{}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := CheckOptions(c.in)
			if c.ok && err != nil {
				t.Fatalf("应通过却报错: %v", err)
			}
			if !c.ok && err == nil {
				t.Fatal("应拒绝却通过")
			}
		})
	}
}

func TestRefreshCollectsCapacityAndSysinfo(t *testing.T) {
	f := newFakeBackend(t)
	rt := loadRouter(t, `{"name":"fake","url":"`+f.srv.URL+`","token":"`+testToken+`","priority":10}`)
	c := New(rt, 10, nil)

	c.Refresh(context.Background())
	snap := c.Snapshot()
	if len(snap.Backends) != 1 {
		t.Fatalf("后端数 = %d", len(snap.Backends))
	}
	b := snap.Backends[0]
	if !b.OK || b.Name != "fake" || b.MaxJobs != 4 || b.MaxSessions != 6 {
		t.Fatalf("容量字段错误: %+v", b)
	}
	if b.Active != 1 || b.Sessions != 2 || b.SessionIdleS != 2700 {
		t.Fatalf("会话/任务字段错误: %+v", b)
	}
	if !b.Sys.OK || b.Sys.MemAvailM != 512 || b.Sys.Procs != 7 {
		t.Fatalf("画像字段错误: %+v", b.Sys)
	}
	if len(b.History) != 1 || b.History[0].MemUsed != 50 || b.History[0].Load1 != 0.5 {
		t.Fatalf("历史样本错误: %+v", b.History)
	}
}

// 趋势是环形缓冲：写超过上限后只保留最近 N 个，且顺序仍是从旧到新。
func TestHistoryRingIsCapped(t *testing.T) {
	f := newFakeBackend(t)
	rt := loadRouter(t, `{"name":"fake","url":"`+f.srv.URL+`","token":"`+testToken+`","priority":10}`)
	c := New(rt, 3, nil)

	for i := 0; i < 5; i++ {
		f.memAvail = int64(100 + i)
		c.Refresh(context.Background())
		time.Sleep(2 * time.Millisecond) // 让 TS 至少可能不同
	}
	h := c.Snapshot().Backends[0].History
	if len(h) != 3 {
		t.Fatalf("历史长度 = %d，应为 3", len(h))
	}
}

// 后端健康检查失败时不应再去打 sysinfo：那只会白等一个超时。
func TestUnhealthyBackendSkipsSysinfo(t *testing.T) {
	f := newFakeBackend(t)
	f.healthy.Store(false)
	rt := loadRouter(t, `{"name":"fake","url":"`+f.srv.URL+`","token":"`+testToken+`","priority":10}`)
	c := New(rt, 10, nil)

	c.Refresh(context.Background())
	b := c.Snapshot().Backends[0]
	if b.OK {
		t.Fatal("503 的后端不应判为健康")
	}
	if f.calls.Load() != 0 {
		t.Fatalf("健康检查失败后仍调用了 %d 次 sysinfo", f.calls.Load())
	}
	if b.Sys.ErrText == "" || b.Note == "" {
		t.Fatalf("应带上不可用原因: sys=%q note=%q", b.Sys.ErrText, b.Note)
	}
}

// local 后端没有 serve 进程，画像由注入的采集函数提供。
func TestLocalBackendUsesInjectedCollector(t *testing.T) {
	rt := loadRouter(t, `{"name":"local","local":true,"priority":0}`)
	called := 0
	c := New(rt, 10, func() proto.SysInfo {
		called++
		return proto.SysInfo{OK: true, Name: "local", MemTotalM: 1806, MemAvailM: 546, MemUsedP: 69.7, Procs: 150}
	})

	// local 后端没有 URL，健康检查走本地判定；只要画像与历史被记录即可。
	c.Refresh(context.Background())
	b := c.Snapshot().Backends[0]
	if called == 0 {
		t.Fatal("注入的采集函数未被调用")
	}
	if !b.Sys.OK || b.Sys.MemAvailM != 546 {
		t.Fatalf("local 画像错误: %+v", b.Sys)
	}
	if len(b.History) != 1 || b.History[0].Procs != 150 {
		t.Fatalf("local 历史错误: %+v", b.History)
	}
	if b.Note != "本机执行" {
		t.Fatalf("local 备注 = %q", b.Note)
	}
}

func TestStateEndpointJSON(t *testing.T) {
	f := newFakeBackend(t)
	rt := loadRouter(t, `{"name":"fake","url":"`+f.srv.URL+`","token":"`+testToken+`","priority":10}`)
	c := New(rt, 10, nil)
	c.Refresh(context.Background())

	srv := httptest.NewServer(c.Handler(""))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/api/state")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	var snap Snapshot
	if err := json.NewDecoder(resp.Body).Decode(&snap); err != nil {
		t.Fatalf("解码失败: %v", err)
	}
	if len(snap.Backends) != 1 || snap.Backends[0].Name != "fake" {
		t.Fatalf("快照内容错误: %+v", snap)
	}
}

func TestPageAndUnknownPath(t *testing.T) {
	rt := loadRouter(t, `{"name":"local","local":true,"priority":0}`)
	c := New(rt, 10, nil)
	srv := httptest.NewServer(c.Handler(""))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	page := string(body)
	for _, want := range []string{"bridge", "api/state", "自动刷新"} {
		if !strings.Contains(page, want) {
			t.Fatalf("页面缺少 %q", want)
		}
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("首页 status = %d", resp.StatusCode)
	}

	// 反代常见形态：前缀保留（/dash/）与剥掉（/）都必须能出页面和状态。
	for _, p := range []string{"/dash/", "/"} {
		r1, err := http.Get(srv.URL + p)
		if err != nil {
			t.Fatal(err)
		}
		b1, _ := io.ReadAll(r1.Body)
		r1.Body.Close()
		if r1.StatusCode != http.StatusOK || !strings.Contains(string(b1), "api/state") {
			t.Fatalf("%s 未返回面板页面（status=%d）", p, r1.StatusCode)
		}
		r2, err := http.Get(srv.URL + strings.TrimSuffix(p, "/") + "/api/state")
		if err != nil {
			t.Fatal(err)
		}
		r2.Body.Close()
		if r2.StatusCode != http.StatusOK {
			t.Fatalf("%sapi/state status = %d", p, r2.StatusCode)
		}
	}

	nf, err := http.Get(srv.URL + "/nope")
	if err != nil {
		t.Fatal(err)
	}
	nf.Body.Close()
	if nf.StatusCode != http.StatusNotFound {
		t.Fatalf("未知路径 status = %d，应为 404", nf.StatusCode)
	}
}

func TestBasicAuthGuard(t *testing.T) {
	rt := loadRouter(t, `{"name":"local","local":true,"priority":0}`)
	c := New(rt, 10, nil)
	srv := httptest.NewServer(c.Handler("admin:s3cret"))
	defer srv.Close()

	unauth, err := http.Get(srv.URL + "/api/state")
	if err != nil {
		t.Fatal(err)
	}
	unauth.Body.Close()
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("无凭据 status = %d，应为 401", unauth.StatusCode)
	}
	if unauth.Header.Get("WWW-Authenticate") == "" {
		t.Fatal("401 应带 WWW-Authenticate，否则浏览器不会弹框")
	}

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/state", nil)
	req.SetBasicAuth("admin", "s3cret")
	ok, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer ok.Body.Close()
	if ok.StatusCode != http.StatusOK {
		t.Fatalf("正确凭据 status = %d", ok.StatusCode)
	}

	bad, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/state", nil)
	bad.SetBasicAuth("admin", "wrong")
	badResp, err := http.DefaultClient.Do(bad)
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("错误凭据 status = %d", badResp.StatusCode)
	}
}

// 没有样本的后端要返回空数组而不是 null：前端 `len(history)` 直接报错。
func TestHistoryNeverNullForBrokenBackend(t *testing.T) {
	f := newFakeBackend(t)
	f.healthy.Store(false)
	rt := loadRouter(t, `{"name":"dead","url":"`+f.srv.URL+`","token":"`+testToken+`","priority":10}`)
	c := New(rt, 10, nil)
	c.Refresh(context.Background())

	raw, err := json.Marshal(c.Snapshot())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), `"history":null`) {
		t.Fatalf("history 序列化成 null:\n%s", raw)
	}
}
