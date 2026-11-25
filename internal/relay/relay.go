// Package relay 是反向挂载模式下的汇聚点。
//
//	执行端  serve -connect ws://relay/v1/tunnel/register   主动外连并注册
//	控制面  shim / dash 按普通 HTTP/WS 访问某个"后端端口"
//
// relay 为每个后端在本机开一个 TCP 端口，把进来的每条连接映射成反向隧道上的
// 一条逻辑流，字节原样透传——它不解析业务字节，所以 shim 与执行端之间的
// HMAC 签名首尾一致，relay 也不需要理解任何上层协议。
//
// 空载语义：没有执行端挂载时该后端"不存在"，后端端口上的连接立即收到 503。
// shim 的健康探测因此判它不可用，会话回落本地。不唤醒、不启停、不等待。
package relay

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/auth"
	"github.com/stickland1101/bridge/internal/tunnel"
)

// RegisterPath 是执行端注册的 WS 端点。
const RegisterPath = "/v1/tunnel/register"

// DefaultMaxConns 是每个后端端口允许的并发连接数上限。
// 正常负载是个位数（几条会话 + dash 的 keep-alive）；上限只为挡住失控的调用方。
const DefaultMaxConns = 256

// Config 配置 relay。
type Config struct {
	// Token 是启动时的共享密钥（没有 TokenSource 时用它）。
	Token string
	// TokenSource 在每次校验时取当前密钥。用它可以从文件读取，从而跟住
	// token 轮换：执行端换了新密钥并重连后，relay 不需要重启也能认。
	TokenSource func() string
	// Backends 是允许注册的后端名；不在表里的名字一律拒绝，避免任意执行端占位。
	Backends []string
	// BackendsSource 让后端集合变成动态的：每次 SyncBackends 读一次，新增的名字
	// 立刻开监听并允许注册，消失的名字关监听并把挂在它上面的执行端踢下线。
	// 一份执行端策略就是一条后端——加账号不用重启 relay。
	//
	// 返回 nil 的语义是“这一轮读不到真相源”（目录暂时不可读/解析失败）：
	// SyncBackends 会保持现状不动。要表示“一个后端都没有”，请返回非 nil 空切片。
	BackendsSource func() []BackendSpec
	// MaxConns 是每个后端的并发连接上限；<=0 取 DefaultMaxConns。
	MaxConns int
	// Tunnel 调整隧道参数（测试用来缩短心跳）；V2 字段由握手协商决定，这里的值被忽略。
	Tunnel tunnel.Options
	// Logf 默认写标准 log。
	Logf func(format string, args ...any)
}

// BackendSpec 是一个后端名与它在本机的监听地址（shim 把 url 指向这个地址）。
type BackendSpec struct {
	Name string
	Addr string
}

// Server 持有已注册的执行端并负责转发。
type Server struct {
	cfg      Config
	enabled  atomic.Bool // 面板/控制文件可以停用一个 group；false 时拒绝新注册
	allowed  map[string]bool
	replay   *auth.ReplayCache
	upgrader websocket.Upgrader

	mu     sync.RWMutex
	agents map[string]*agent
	slots  map[string]chan struct{} // 每后端的连接配额

	// 动态后端：specMu 保护 specs/listeners，不与上面的 agents 锁混用，
	// 避免「关监听」时阻塞注册/转发。
	specMu    sync.Mutex
	specs     map[string]string // 后端名 -> 本机监听地址
	listeners map[string]net.Listener

	emptyLog sync.Map // 后端名 -> *rateLog，空载拒绝日志限频
}

type agent struct {
	name   string
	mux    *tunnel.Mux
	remote string
	since  time.Time
}

// allowedName 报告某个后端名当前是否允许注册。
func (s *Server) allowedName(name string) bool {
	s.mu.RLock()
	ok := s.allowed[name]
	s.mu.RUnlock()
	return ok
}

// slotFor 返回某个后端的连接配额（动态后端按需创建）。
func (s *Server) slotFor(name string) chan struct{} {
	s.mu.RLock()
	slot := s.slots[name]
	s.mu.RUnlock()
	if slot != nil {
		return slot
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if slot = s.slots[name]; slot == nil {
		slot = make(chan struct{}, s.cfg.MaxConns)
		s.slots[name] = slot
	}
	return slot
}

// SyncBackends 把「期望的后端集合」对齐到实际监听：新增的开端口、消失的关端口。
//
// 这是 relay 的热加载入口。执行端策略是唯一真相源（executor apply 写出来的
// backends.json 与策略目录），relay 只负责让端口与白名单跟上，所以加一个账号
// 不需要重启 relay —— 已经在跑的会话也不会被打断。
//
// 端口起不来（被占用）时只跳过这一个后端并记日志：一个坏策略不能拖垮整个 relay，
// 其它后端继续服务。返回本次新增/移除的名字，便于调用方打日志、测试断言。
func (s *Server) SyncBackends() (added, removed []string) {
	if !s.Enabled() {
		// 停用中的 group 不重新打开后端端口；启用时调用方会再同步一次。
		return nil, nil
	}
	if s.cfg.BackendsSource == nil {
		return nil, nil
	}
	items := s.cfg.BackendsSource()
	if items == nil {
		// nil 表示“这次读不到真相源”（目录暂时不可读/解析失败）：
		// 保持现有后端不动，不能因为一次瞬时错误把所有在线执行端踢下线。
		return nil, nil
	}
	want := make(map[string]string)
	for _, spec := range items {
		if spec.Name == "" || spec.Addr == "" {
			continue
		}
		if spec.Addr != "" && !strings.Contains(spec.Addr, ":") {
			s.cfg.Logf("BACKEND %s 地址缺少端口：%q，跳过", spec.Name, spec.Addr)
			continue
		}
		want[spec.Name] = spec.Addr
	}

	s.specMu.Lock()
	for name, ln := range s.listeners {
		if _, ok := want[name]; ok {
			continue
		}
		// 后端被移除：先关监听（新请求立即失败），再踢掉已挂载的执行端。
		_ = ln.Close()
		delete(s.listeners, name)
		delete(s.specs, name)
		s.mu.Lock()
		delete(s.allowed, name)
		delete(s.slots, name)
		ag := s.agents[name]
		delete(s.agents, name)
		s.mu.Unlock()
		if ag != nil {
			ag.mux.Close()
		}
		removed = append(removed, name)
	}
	for name, addr := range want {
		if old, ok := s.listeners[name]; ok {
			if s.specs[name] == addr {
				continue
			}
			// 同名后端改了监听地址：先在新地址开监听，成功后再关旧端口。
			// 这样端口写错时旧后端仍然可用，不会因为一次坏配置把在线执行端断掉。
			ln, err := net.Listen("tcp", addr)
			if err != nil {
				s.cfg.Logf("BACKEND %s 改地址 %s -> %s: %v（保留旧监听）", name, s.specs[name], addr, err)
				continue
			}
			s.listeners[name] = ln
			s.specs[name] = addr
			_ = old.Close()
			s.cfg.Logf("relay backend %s -> %s（地址热更新，旧端口已关闭）", name, ln.Addr())
			go s.ServeBackend(ln, name)
			added = append(added, name)
			continue
		}
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			s.cfg.Logf("BACKEND %s listen %s: %v（跳过，其它后端不受影响）", name, addr, err)
			continue
		}
		s.listeners[name] = ln
		s.specs[name] = addr
		s.mu.Lock()
		s.allowed[name] = true
		if s.slots[name] == nil {
			s.slots[name] = make(chan struct{}, s.cfg.MaxConns)
		}
		s.mu.Unlock()
		s.cfg.Logf("relay backend %s -> %s（热加载）", name, ln.Addr())
		go s.ServeBackend(ln, name)
		added = append(added, name)
	}
	s.specMu.Unlock()
	sort.Strings(added)
	sort.Strings(removed)
	return added, removed
}

// CloseBackends 关掉动态后端的所有监听（静态后端由调用方自己管）。
func (s *Server) CloseBackends() {
	s.specMu.Lock()
	defer s.specMu.Unlock()
	for name, ln := range s.listeners {
		_ = ln.Close()
		delete(s.listeners, name)
	}
}

// token 返回当前用于校验的密钥。
func (s *Server) token() string {
	if s.cfg.TokenSource != nil {
		return s.cfg.TokenSource()
	}
	return s.cfg.Token
}

// Enabled 报告这个 relay group 当前是否接受新注册。
func (s *Server) Enabled() bool { return s.enabled.Load() }

// BackendNames 返回当前允许注册的后端名（按名字排序）。
// 面板用它展示 group 成员；策略删除/新增后 SyncBackends 会同步这张表。
func (s *Server) BackendNames() []string {
	s.mu.RLock()
	out := make([]string, 0, len(s.allowed))
	for name := range s.allowed {
		out = append(out, name)
	}
	s.mu.RUnlock()
	sort.Strings(out)
	return out
}

// SetEnabled 停用/启用一个 relay group。
//
// 停用时：立即拒绝新注册，断开已挂载的执行端，并关闭动态后端监听；
// 注册端点本身保持存活，这样 /v1/health 仍能报告 enabled=false，面板不会
// 因为端口消失而误判进程死亡。启用时只恢复标志，后端端口由调用方随后
// SyncBackends 重开（SyncBackends 在停用状态下是 no-op，避免定时轮询
// 把刚关掉的端口又打开）。
func (s *Server) SetEnabled(on bool) {
	if on {
		s.enabled.Store(true)
		return
	}
	s.enabled.Store(false)
	s.Close()
	s.CloseBackends()
}

// TokenSourceFromFile 返回一个跟随文件轮换的密钥读取器。
//
// 为什么不只在启动时读一次：执行端租约重建会轮换 token，而 relay 是常驻进程。
// 2026-11-22 就因此出现过“端口有人守着、注册永远 401”的死链——控制面用旧密钥
// 验签。现在按 mtime+size 缓存重读，同秒内重写也能识别；文件临时读不到时沿用
// 上一次的值（瞬时 IO 错误不应该把在线执行端全部踢下线）。
func TokenSourceFromFile(path string) func() string {
	var mu sync.Mutex
	var last string
	var mod time.Time
	var size int64
	return func() string {
		mu.Lock()
		defer mu.Unlock()
		st, err := os.Stat(path)
		if err == nil && (last == "" || !st.ModTime().Equal(mod) || st.Size() != size) {
			if raw, rerr := os.ReadFile(path); rerr == nil {
				if v := strings.TrimSpace(string(raw)); v != "" {
					last, mod, size = v, st.ModTime(), st.Size()
				}
			}
		}
		return last
	}
}

// New 构造 relay。
func New(cfg Config) *Server {
	if cfg.MaxConns <= 0 {
		cfg.MaxConns = DefaultMaxConns
	}
	if cfg.Logf == nil {
		cfg.Logf = log.Printf
	}
	s := &Server{
		cfg:       cfg,
		allowed:   make(map[string]bool, len(cfg.Backends)),
		replay:    auth.NewReplayCache(),
		agents:    make(map[string]*agent),
		slots:     make(map[string]chan struct{}, len(cfg.Backends)),
		specs:     make(map[string]string, len(cfg.Backends)),
		listeners: make(map[string]net.Listener, len(cfg.Backends)),
		upgrader: websocket.Upgrader{
			ReadBufferSize:  32 << 10,
			WriteBufferSize: 32 << 10,
			CheckOrigin:     func(*http.Request) bool { return true }, // 非浏览器客户端，靠 HMAC 鉴权
		},
	}
	for _, name := range cfg.Backends {
		s.allowed[name] = true
		s.slots[name] = make(chan struct{}, cfg.MaxConns)
	}
	s.enabled.Store(true)
	return s
}

// Handler 返回注册端点与只读状态端点。
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(RegisterPath, s.handleRegister)
	mux.HandleFunc("/v1/agents", s.handleAgents)
	mux.HandleFunc("/v1/health", s.handleHealth)
	return mux
}

// registerMsg 是注册握手的首帧。Mux 是 v2 新增字段：旧 relay 会忽略它，
// 旧执行端不会发它，两种情况都自然落回 v1。
type registerMsg struct {
	Name  string `json:"name"`
	TS    string `json:"ts"`
	Nonce string `json:"nonce"`
	Sig   string `json:"sig"`
	Mux   int    `json:"mux,omitempty"`
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if !s.Enabled() {
		http.Error(w, "relay group disabled", http.StatusServiceUnavailable)
		return
	}
	ws, err := s.upgrader.Upgrade(w, r, nil)
	if err != nil {
		s.cfg.Logf("REGISTER upgrade: %v", err)
		return
	}
	// 首帧必须是注册 JSON，10 秒内完成；限长防止未鉴权的对端塞大包。
	ws.SetReadLimit(4 << 10)
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	mt, data, err := ws.ReadMessage()
	if err != nil || mt != websocket.TextMessage {
		s.cfg.Logf("REGISTER read: mt=%d err=%v", mt, err)
		ws.Close()
		return
	}
	var msg registerMsg
	if json.Unmarshal(data, &msg) != nil {
		s.cfg.Logf("REGISTER bad json from %s", ws.RemoteAddr())
		ws.Close()
		return
	}
	if !s.allowedName(msg.Name) {
		// 最后再同步一次：刚写好的策略应该立刻能用，而不是等下一轮定时刷新。
		s.SyncBackends()
	}
	if !s.allowedName(msg.Name) {
		s.cfg.Logf("REGISTER reject name=%q not in backend list", msg.Name)
		ws.Close()
		return
	}
	now := time.Now()
	if err := auth.Verify(s.token(), msg.TS, msg.Nonce, "REGISTER", msg.Name, "", "", msg.Sig, now); err != nil {
		s.cfg.Logf("REGISTER auth name=%s: %v", msg.Name, err)
		ws.Close()
		return
	}
	if !s.replay.Accept(msg.Nonce, now) {
		s.cfg.Logf("REGISTER replay nonce=%s name=%s", msg.Nonce, msg.Name)
		ws.Close()
		return
	}

	v2 := msg.Mux >= 2
	ack := "OK " + msg.Name
	if v2 {
		ack += " mux=2"
	}
	_ = ws.SetWriteDeadline(now.Add(10 * time.Second))
	if err := ws.WriteMessage(websocket.TextMessage, []byte(ack)); err != nil {
		s.cfg.Logf("REGISTER ack write: %v", err)
		ws.Close()
		return
	}

	opt := s.cfg.Tunnel
	opt.V2 = v2
	ag := &agent{
		name:   msg.Name,
		mux:    tunnel.NewWithOptions(ws, false, opt), // relay 侧主动 Open 流
		remote: ws.RemoteAddr().String(),
		since:  now,
	}
	s.mu.Lock()
	old := s.agents[msg.Name]
	s.agents[msg.Name] = ag
	s.mu.Unlock()
	if old != nil {
		// 同名重连：新隧道顶替旧隧道。关掉旧的会 RST 它上面所有流，
		// 挂在旧隧道上的请求立即失败而不是等超时。
		// 顶替是“多会话同时 1006”的候选触发源之一：记下旧隧道死时
		// 还挂着多少条流，事后能从日志里数出这一顶替杀了几个会话。
		st := old.mux.Stats()
		old.mux.Close()
		s.cfg.Logf("REGISTER-REPLACED name=%s old_remote=%s old_uptime=%s old_streams=%d old_opened=%d",
			msg.Name, old.remote, time.Since(old.since).Round(time.Second), st.Streams, st.Opened)
	}
	s.cfg.Logf("REGISTER OK name=%s remote=%s mux=v%d", msg.Name, ag.remote, muxVer(v2))

	<-ag.mux.Done()
	s.mu.Lock()
	if s.agents[msg.Name] == ag {
		delete(s.agents, msg.Name)
	}
	s.mu.Unlock()
	// 隧道断开时的快照：streams 是断开瞬间还挂在隧道上的流数（= 同时被
	// 断掉的会话/请求数），uptime 与 err 用于判断是“刚建就死”还是“跑了
	// 很久后闪断”。Stats() 在隧道死后仍返回关闭瞬间快照到的流数。
	st := ag.mux.Stats()
	s.cfg.Logf("DISCONNECT name=%s remote=%s uptime=%s streams=%d opened=%d rtt_ms=%d err=%v (空载，后端暂停挂载)",
		msg.Name, ag.remote, time.Since(ag.since).Round(time.Second), st.Streams, st.Opened, st.RTT.Milliseconds(), ag.mux.Err())
}

func muxVer(v2 bool) int {
	if v2 {
		return 2
	}
	return 1
}

// AgentView 是 /v1/agents 的一项。前四个字段是看门狗依赖的稳定契约，其余为 v2 新增。
type AgentView struct {
	Name     string `json:"name"`
	Remote   string `json:"remote"`
	Since    string `json:"since"`
	UptimeS  int64  `json:"uptime_s"`
	Mux      int    `json:"mux"`
	Streams  int    `json:"streams"`
	Opened   uint64 `json:"opened"`
	RTTMs    int64  `json:"rtt_ms"`
	BytesIn  uint64 `json:"bytes_in"`
	BytesOut uint64 `json:"bytes_out"`
}

// Agents 返回当前挂载的执行端，按名字排序。
func (s *Server) Agents() []AgentView {
	s.mu.RLock()
	out := make([]AgentView, 0, len(s.agents))
	for _, a := range s.agents {
		st := a.mux.Stats()
		out = append(out, AgentView{
			Name: a.name, Remote: a.remote,
			Since:   a.since.Format(time.RFC3339),
			UptimeS: int64(time.Since(a.since).Seconds()),
			Mux:     muxVer(st.V2), Streams: st.Streams, Opened: st.Opened,
			RTTMs:   st.RTT.Milliseconds(),
			BytesIn: st.BytesIn, BytesOut: st.BytesOut,
		})
	}
	s.mu.RUnlock()
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (s *Server) handleAgents(w http.ResponseWriter, r *http.Request) {
	out := s.Agents()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"agents": out, "count": len(out), "enabled": s.Enabled()})
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	n := len(s.agents)
	s.mu.RUnlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "role": "relay", "agents": n, "enabled": s.Enabled()})
}

// ServeBackend 在 ln 上接受连接并转发给名为 name 的执行端，直到 ln 关闭。
func (s *Server) ServeBackend(ln net.Listener, name string) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go s.handleConn(conn, name)
	}
}

// Close 断开所有执行端。挂起的请求随隧道关闭立即失败。
func (s *Server) Close() {
	s.mu.Lock()
	agents := s.agents
	s.agents = make(map[string]*agent)
	s.mu.Unlock()
	for _, a := range agents {
		a.mux.Close()
	}
}

const unavailable = "HTTP/1.1 503 Service Unavailable\r\n" +
	"Content-Type: text/plain; charset=utf-8\r\n" +
	"Cache-Control: no-store\r\n" +
	"Connection: close\r\n" +
	"Content-Length: 0\r\n\r\n"

// refuse 回一个最小的 503。对 WS 握手同样是失败，shim 会换后端或回落本地。
//
// 顺序很重要，两头都踩过坑：
//   - 不能抢在请求之前应答：Go 的 HTTP 客户端（shim/dash 的健康探测）会把它当成
//     "未经请求的响应"直接报错，调用方看到的就不是 503。所以先读到请求头结束。
//   - 不能写完就关：对端还有没读走的字节时 close 会触发 RST，客户端可能在读到
//     503 之前先看到 connection reset。所以先半关闭送出 FIN，再把余下的读掉。
//
// 全程限时限量，拒绝路径不会被慢客户端拖住。
func refuse(conn net.Conn) {
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	readRequestHead(conn)
	if _, err := io.WriteString(conn, unavailable); err != nil {
		return
	}
	if tc, ok := conn.(*net.TCPConn); ok {
		_ = tc.CloseWrite()
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(conn, 1<<20))
}

// readRequestHead 读到 HTTP 请求头结束（空行）、8KB 或出错为止。
func readRequestHead(conn net.Conn) {
	var buf [1024]byte
	var tail [4]byte // 跨 Read 边界匹配 \r\n\r\n
	for total := 0; total < 8<<10; {
		n, err := conn.Read(buf[:])
		for _, c := range buf[:n] {
			tail = [4]byte{tail[1], tail[2], tail[3], c}
			if tail == [4]byte{'\r', '\n', '\r', '\n'} {
				return
			}
		}
		total += n
		if err != nil {
			return
		}
	}
}

var copyPool = sync.Pool{New: func() any {
	b := make([]byte, 32<<10)
	return &b
}}

func copyBuf(dst io.Writer, src io.Reader) {
	bp := copyPool.Get().(*[]byte)
	_, _ = io.CopyBuffer(struct{ io.Writer }{dst}, struct{ io.Reader }{src}, *bp)
	copyPool.Put(bp)
}

// handleConn 把一条来自控制面的连接接到执行端的一条逻辑流上。
func (s *Server) handleConn(conn net.Conn, name string) {
	defer conn.Close()

	s.mu.RLock()
	ag := s.agents[name]
	s.mu.RUnlock()
	if ag == nil {
		s.logEmpty(name)
		refuse(conn)
		return
	}
	slot := s.slotFor(name)
	select {
	case slot <- struct{}{}:
		defer func() { <-slot }()
	default:
		s.cfg.Logf("BACKEND %s 连接数达到上限 %d，拒绝 %s", name, cap(slot), conn.RemoteAddr())
		refuse(conn)
		return
	}

	st, err := ag.mux.Open()
	if err != nil {
		s.cfg.Logf("BACKEND %s open stream: %v（断联）", name, err)
		refuse(conn)
		return
	}
	defer st.Close()

	// 控制面 -> 执行端。读到 EOF/出错都只做半关闭：响应可能还在路上。
	upDone := make(chan struct{})
	go func() {
		defer close(upDone)
		copyBuf(st, conn)
		_ = st.CloseWrite()
	}()

	// 执行端 -> 控制面。
	copyBuf(conn, st)
	select {
	case <-st.Done():
		// 流被复位或隧道断了：两个方向都没有意义了，直接收尾（defer 关 conn 会叫醒上行）。
		// 干净的半关闭（对端正常结束）走不到这里：remoteEOF 只会让 copyBuf
		// 读到 EOF，不会关 doneCh。所以这一行只在“流异常死亡”时出现——
		// 隧道/relay 一抖，同后端所有会话在同一秒各记一行，事后数行数
		// 就能确认是不是集群断开、死了几个。
		s.cfg.Logf("RELAY-STREAM-DROP backend=%s remote=%s err=%v", name, conn.RemoteAddr(), ag.mux.Err())
		return
	default:
	}
	// 执行端只是半关闭：把 FIN 传给控制面，等它发完剩下的请求体或自己关闭。
	if tc, ok := conn.(*net.TCPConn); ok {
		_ = tc.CloseWrite()
	}
	select {
	case <-upDone:
	case <-st.Done():
	}
}

// rateLog 让"空载拒绝"每个后端每 30 秒最多记一行。
// dash 每 5 秒探测一次，不限频的话空载期间日志全是这一句。
type rateLog struct {
	last    atomic.Int64
	skipped atomic.Int64
}

func (s *Server) logEmpty(name string) {
	v, _ := s.emptyLog.LoadOrStore(name, &rateLog{})
	rl := v.(*rateLog)
	now := time.Now().Unix()
	last := rl.last.Load()
	if now-last < 30 || !rl.last.CompareAndSwap(last, now) {
		rl.skipped.Add(1)
		return
	}
	extra := ""
	if n := rl.skipped.Swap(0); n > 0 {
		extra = fmt.Sprintf("（此前 %d 次未记录）", n)
	}
	s.cfg.Logf("BACKEND %s 空载（无执行端挂载），拒绝连接%s", name, extra)
}
