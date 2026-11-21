package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/auth"
	"github.com/stickland1101/bridge/internal/tunnel"
	"github.com/stickland1101/bridge/internal/v1ref"
)

const testToken = "relay-test-token-0123456789abcdef"

type fixture struct {
	t       *testing.T
	rs      *Server
	regURL  string // ws://.../v1/tunnel/register
	httpURL string // 注册端点所在的 http 基址
	backend string // 后端端口 host:port
	logs    *logBuf
}

type logBuf struct {
	mu sync.Mutex
	b  []string
}

func (l *logBuf) logf(f string, a ...any) {
	l.mu.Lock()
	l.b = append(l.b, fmt.Sprintf(f, a...))
	l.mu.Unlock()
}

func (l *logBuf) count(sub string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, s := range l.b {
		if strings.Contains(s, sub) {
			n++
		}
	}
	return n
}

func newFixture(t *testing.T, cfg Config) *fixture {
	t.Helper()
	lb := &logBuf{}
	cfg.Token = testToken
	if cfg.Backends == nil {
		cfg.Backends = []string{"agent"}
	}
	cfg.Logf = lb.logf
	if cfg.Tunnel.PingInterval == 0 {
		cfg.Tunnel.PingInterval = 50 * time.Millisecond
	}
	rs := New(cfg)
	reg := httptest.NewServer(rs.Handler())
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go rs.ServeBackend(ln, "agent")
	t.Cleanup(func() { ln.Close(); rs.Close(); reg.Close() })
	return &fixture{
		t: t, rs: rs, logs: lb,
		httpURL: reg.URL,
		regURL:  "ws" + strings.TrimPrefix(reg.URL, "http") + RegisterPath,
		backend: ln.Addr().String(),
	}
}

// executor 模拟一个新版执行端：注册后在隧道上跑 handler。
func (f *fixture) executor(h http.Handler) *tunnel.Mux {
	f.t.Helper()
	m, err := Dial(context.Background(), f.regURL, "agent", testToken, tunnel.Options{PingInterval: 50 * time.Millisecond})
	if err != nil {
		f.t.Fatalf("执行端注册失败：%v", err)
	}
	srv := &http.Server{Handler: h}
	go srv.Serve(tunnel.NewListener(m, "tunnel://agent"))
	f.t.Cleanup(func() { srv.Close(); m.Close() })
	f.waitAgents(1)
	return m
}

func (f *fixture) waitAgents(n int) {
	f.t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if len(f.rs.Agents()) == n {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	f.t.Fatalf("等待 agents=%d 超时，当前 %d", n, len(f.rs.Agents()))
}

func (f *fixture) client() *http.Client {
	return &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
}

func (f *fixture) get(path string) (int, string) {
	f.t.Helper()
	resp, err := f.client().Get("http://" + f.backend + path)
	if err != nil {
		f.t.Fatalf("GET %s: %v", path, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func echoHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/ping", func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "pong") })
	mux.HandleFunc("/echo", func(w http.ResponseWriter, r *http.Request) { io.Copy(w, r.Body) })
	mux.HandleFunc("/hang", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	})
	up := websocket.Upgrader{}
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		for {
			mt, d, err := c.ReadMessage()
			if err != nil {
				return
			}
			if c.WriteMessage(mt, d) != nil {
				return
			}
		}
	})
	return mux
}

// P2：空载即失效 —— 没有执行端时后端端口必须立刻 503，且日志限频。
func TestEmptyBackendReturns503(t *testing.T) {
	f := newFixture(t, Config{})
	for i := 0; i < 20; i++ {
		if code, _ := f.get("/v1/health"); code != 503 {
			t.Fatalf("空载应 503，得到 %d", code)
		}
	}
	if n := f.logs.count("空载"); n != 1 {
		t.Fatalf("20 次空载拒绝应只记 1 行日志，实际 %d", n)
	}
}

func TestForwardHTTPAndWebSocket(t *testing.T) {
	f := newFixture(t, Config{})
	m := f.executor(echoHandler())
	if !m.V2() {
		t.Fatal("新 relay + 新执行端应协商出 v2")
	}
	if code, body := f.get("/ping"); code != 200 || body != "pong" {
		t.Fatalf("got %d %q", code, body)
	}

	// 大请求体 + 大响应体：覆盖流控下的双向转发。
	payload := make([]byte, 3<<20)
	rand.Read(payload)
	resp, err := f.client().Post("http://"+f.backend+"/echo", "application/octet-stream", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	got, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !bytes.Equal(got, payload) {
		t.Fatalf("3MiB 回显不一致：got %d bytes", len(got))
	}

	ws, _, err := websocket.DefaultDialer.Dial("ws://"+f.backend+"/ws", nil)
	if err != nil {
		t.Fatalf("WS 经 relay 握手失败：%v", err)
	}
	defer ws.Close()
	for i := 0; i < 5; i++ {
		msg := []byte(strings.Repeat("x", 1+i*20000))
		if err := ws.WriteMessage(websocket.BinaryMessage, msg); err != nil {
			t.Fatal(err)
		}
		_, d, err := ws.ReadMessage()
		if err != nil || !bytes.Equal(d, msg) {
			t.Fatalf("ws echo %d 失败：%v", i, err)
		}
	}
}

// /v1/agents 是看门狗依赖的契约：旧字段必须在，v2 字段是增量。
func TestAgentsContract(t *testing.T) {
	f := newFixture(t, Config{})
	f.executor(echoHandler())
	f.get("/ping")

	resp, err := http.Get(f.httpURL + "/v1/agents")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out struct {
		Agents []map[string]any `json:"agents"`
		Count  int              `json:"count"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	if out.Count != 1 || len(out.Agents) != 1 {
		t.Fatalf("count=%d agents=%d", out.Count, len(out.Agents))
	}
	a := out.Agents[0]
	for _, k := range []string{"name", "remote", "since", "uptime_s", "mux", "streams", "rtt_ms", "bytes_in", "bytes_out"} {
		if _, ok := a[k]; !ok {
			t.Errorf("/v1/agents 缺字段 %q：%s", k, raw)
		}
	}
	if a["name"] != "agent" || a["mux"].(float64) != 2 {
		t.Fatalf("unexpected agent: %s", raw)
	}
	if _, err := time.Parse(time.RFC3339, a["since"].(string)); err != nil {
		t.Fatalf("since 应为 RFC3339：%v", err)
	}
}

// 注册握手的四种拒绝：未知名、错签名、重放、过期时间戳。
func TestRegisterRejections(t *testing.T) {
	f := newFixture(t, Config{})
	register := func(name, token, ts, nonce string) (string, error) {
		ws, _, err := websocket.DefaultDialer.Dial(f.regURL, nil)
		if err != nil {
			return "", err
		}
		defer ws.Close()
		msg, _ := json.Marshal(registerMsg{Name: name, TS: ts, Nonce: nonce, Sig: auth.Sign(token, ts, nonce, "REGISTER", name, "", "")})
		ws.WriteMessage(websocket.TextMessage, msg)
		ws.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, data, err := ws.ReadMessage()
		return string(data), err
	}
	now := strconv.FormatInt(time.Now().Unix(), 10)
	old := strconv.FormatInt(time.Now().Add(-time.Hour).Unix(), 10)

	if ack, err := register("intruder", testToken, now, "n1"); err == nil {
		t.Fatalf("未在 -backend 列表里的名字应被拒绝，却收到 %q", ack)
	}
	if ack, err := register("agent", "wrong-token-wrong-token-wrong", now, "n2"); err == nil {
		t.Fatalf("错误密钥应被拒绝，却收到 %q", ack)
	}
	if ack, err := register("agent", testToken, old, "n3"); err == nil {
		t.Fatalf("过期时间戳应被拒绝，却收到 %q", ack)
	}
	if ack, err := register("agent", testToken, now, "n4"); err != nil || !strings.HasPrefix(ack, "OK agent") {
		t.Fatalf("合法注册应成功：%q %v", ack, err)
	}
	if ack, err := register("agent", testToken, now, "n4"); err == nil {
		t.Fatalf("同一 nonce 重放应被拒绝，却收到 %q", ack)
	}
	f.waitAgents(0)
}

// 执行端掉线：挂起的请求必须立刻失败，后端回到 503。
func TestAgentDisconnectAbortsInflight(t *testing.T) {
	f := newFixture(t, Config{})
	m := f.executor(echoHandler())

	conn, err := net.Dial("tcp", f.backend)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	fmt.Fprint(conn, "GET /hang HTTP/1.1\r\nHost: x\r\n\r\n")
	buf := make([]byte, 256)
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if n, err := conn.Read(buf); err != nil || !strings.HasPrefix(string(buf[:n]), "HTTP/1.1 200") {
		t.Fatalf("应先收到响应头：%q %v", buf[:n], err)
	}

	m.Close() // 执行端掉线
	start := time.Now()
	conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := io.Copy(io.Discard, conn); err != nil {
		t.Fatalf("断联后挂起的连接应被 relay 关闭（EOF），得到 %v", err)
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("断联感知耗时 %v，应为即时", d)
	}
	f.waitAgents(0)
	if code, _ := f.get("/ping"); code != 503 {
		t.Fatalf("断联后应回到 503，得到 %d", code)
	}
}

// 同名重连：新隧道顶替旧隧道，旧隧道被关闭，流量走新隧道。
func TestSameNameReconnectReplacesOld(t *testing.T) {
	f := newFixture(t, Config{})
	tag := func(s string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, s) })
	}
	old := f.executor(tag("old"))
	if _, body := f.get("/"); body != "old" {
		t.Fatalf("got %q", body)
	}
	f.executor(tag("new"))
	select {
	case <-old.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("旧隧道应被顶替关闭")
	}
	// 旧隧道的 DISCONNECT 不能把新注册从表里删掉。
	time.Sleep(50 * time.Millisecond)
	f.waitAgents(1)
	if _, body := f.get("/"); body != "new" {
		t.Fatalf("顶替后流量应走新隧道，得到 %q", body)
	}
}

// 连接上限：超出即 503，释放后恢复。
func TestMaxConnsLimit(t *testing.T) {
	f := newFixture(t, Config{MaxConns: 2})
	f.executor(echoHandler())
	var held []net.Conn
	for i := 0; i < 2; i++ {
		c, err := net.Dial("tcp", f.backend)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprint(c, "GET /hang HTTP/1.1\r\nHost: x\r\n\r\n")
		c.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, err := c.Read(make([]byte, 64)); err != nil {
			t.Fatal(err)
		}
		held = append(held, c)
	}
	if code, _ := f.get("/ping"); code != 503 {
		t.Fatalf("超出上限应 503，得到 %d", code)
	}
	for _, c := range held {
		c.Close()
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		if code, _ := f.get("/ping"); code == 200 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("释放连接后配额未恢复")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// 流也必须跟着回收，否则执行端那头会越积越多。
	deadline = time.Now().Add(2 * time.Second)
	for f.rs.Agents()[0].Streams != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("连接全部关闭后隧道上仍有 %d 条流", f.rs.Agents()[0].Streams)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// 滚动升级：旧执行端（v1 握手 + v1 隧道）挂到新 relay 上必须照常工作。
func TestOldExecutorAgainstNewRelay(t *testing.T) {
	f := newFixture(t, Config{})
	ws, _, err := websocket.DefaultDialer.Dial(f.regURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	// 旧执行端的注册帧：没有 mux 字段。
	msg, _ := json.Marshal(map[string]string{"name": "agent", "ts": ts, "nonce": "old-1",
		"sig": auth.Sign(testToken, ts, "old-1", "REGISTER", "agent", "", "")})
	ws.WriteMessage(websocket.TextMessage, msg)
	_, ack, err := ws.ReadMessage()
	if err != nil || string(ack) != "OK agent" {
		t.Fatalf("对旧执行端的应答必须与旧 relay 完全一致，得到 %q %v", ack, err)
	}
	old := v1ref.New(ws, true)
	defer old.Close()
	srv := &http.Server{Handler: echoHandler()}
	go func() {
		for {
			s, err := old.Accept()
			if err != nil {
				return
			}
			go srv.Serve(&oneConnListener{c: s})
		}
	}()
	defer srv.Close()
	f.waitAgents(1)

	if v := f.rs.Agents()[0].Mux; v != 1 {
		t.Fatalf("旧执行端应以 v1 运行，得到 mux=%d", v)
	}
	for i := 0; i < 3; i++ {
		if code, body := f.get("/ping"); code != 200 || body != "pong" {
			t.Fatalf("新 relay→旧执行端第 %d 次请求失败：%d %q", i, code, body)
		}
	}
}

// 滚动升级：新执行端挂到旧 relay 上（旧 relay 回 "OK name"，不带 mux=2）。
func TestNewExecutorAgainstOldRelayAck(t *testing.T) {
	up := websocket.Upgrader{}
	got := make(chan *v1ref.Mux, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		_, data, _ := ws.ReadMessage()
		var msg struct{ Name string }
		json.Unmarshal(data, &msg) // 旧 relay 的结构体里没有 mux 字段，自然忽略
		ws.WriteMessage(websocket.TextMessage, []byte("OK "+msg.Name))
		got <- v1ref.New(ws, false)
	}))
	defer srv.Close()

	m, err := Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http"), "agent", testToken, tunnel.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if m.V2() {
		t.Fatal("旧 relay 未声明 mux=2，执行端必须退回 v1")
	}
	oldRelay := <-got
	defer oldRelay.Close()
	hs := &http.Server{Handler: echoHandler()}
	go hs.Serve(tunnel.NewListener(m, "t"))
	defer hs.Close()

	hc := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{
		Dial: func(string, string) (net.Conn, error) { return oldRelay.Open() }}}
	resp, err := hc.Get("http://tunnel/ping")
	if err != nil {
		t.Fatalf("旧 relay→新执行端请求失败：%v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "pong" {
		t.Fatalf("got %q", body)
	}
}

type oneConnListener struct {
	c    net.Conn
	once sync.Once
	done chan struct{}
}

func (l *oneConnListener) Accept() (net.Conn, error) {
	var c net.Conn
	l.once.Do(func() { c = l.c; l.done = make(chan struct{}) })
	if c != nil {
		return c, nil
	}
	<-l.done
	return nil, net.ErrClosed
}
func (l *oneConnListener) Close() error {
	l.once.Do(func() { l.done = make(chan struct{}) })
	select {
	case <-l.done:
	default:
		close(l.done)
	}
	return nil
}
func (l *oneConnListener) Addr() net.Addr { return l.c.LocalAddr() }

// 密钥文件轮换后必须立刻生效：relay 是常驻进程，只读一次就会永久 401。
func TestTokenSourceFromFileFollowsRotation(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "token")
	if err := os.WriteFile(path, []byte("aaaaaaaaaaaaaaaaaaaaaaaa\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	src := TokenSourceFromFile(path)
	if got := src(); got != "aaaaaaaaaaaaaaaaaaaaaaaa" {
		t.Fatalf("首次读取 = %q", got)
	}
	// 同秒内重写也要能被识别（mtime 精度不够，靠 size 变化兜住）。
	if err := os.WriteFile(path, []byte("bbbbbbbbbbbbbbbbbbbbbbbb"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := src(); got != "bbbbbbbbbbbbbbbbbbbbbbbb" {
		t.Fatalf("轮换后读取 = %q", got)
	}
	// 文件暂时读不到时沿用上一次的值：瞬时 IO 错误不该踢掉在线执行端。
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if got := src(); got != "bbbbbbbbbbbbbbbbbbbbbbbb" {
		t.Fatalf("文件消失后读取 = %q", got)
	}
}
