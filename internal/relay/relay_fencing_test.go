package relay

// 阶段 3 验收：
//   - 注册分配 (monotonic generation, random token)，旧持有者写回被拒；
//   - frp runID：不同实例同名拒绝、健康隧道同实例重注册无操作；
//   - NATS 幂等键：2 分钟窗口内 80 次重注册 = 1 次顶替 + 79 次去重。

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/auth"
	"github.com/stickland1101/bridge/internal/tunnel"
)

var rawNonce atomic.Uint64

// executorIdentity 用带实例身份的执行端注册，并在隧道上跑 echo handler。
// 心跳参数与 executor() 保持一致：PingInterval 50ms 时若 PongTimeout 留空会
// 退化成 50ms，-race 下注册风暴一多就会把健康隧道判成 pong 超时死掉。
func (f *fixture) executorIdentity(id Identity) *tunnel.Mux {
	f.t.Helper()
	m, err := DialWithIdentity(context.Background(), f.regURL, "agent", testToken, "", id,
		fastPingOptions())
	if err != nil {
		f.t.Fatalf("带身份注册失败：%v", err)
	}
	srv := &http.Server{Handler: echoHandler()}
	go srv.Serve(tunnel.NewListener(m, "tunnel://agent"))
	f.t.Cleanup(func() { srv.Close(); m.Close() })
	f.waitAgents(1)
	return m
}

// registerRaw 发一次带身份的首帧并读回 ack。调用方负责关闭返回的 WS。
func registerRaw(t *testing.T, f *fixture, runID, idKey string) (string, *websocket.Conn) {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial(f.regURL, nil)
	if err != nil {
		t.Fatalf("dial register: %v", err)
	}
	nonce := "raw-" + strconv.FormatUint(rawNonce.Add(1), 10) + "-" + authNonceSuffix(t)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	msg, _ := json.Marshal(registerMsg{
		Name: "agent", TS: ts, Nonce: nonce,
		Sig:   auth.Sign(testToken, ts, nonce, "REGISTER", "agent", "", ""),
		Mux:   2,
		RunID: runID, IDKey: idKey,
	})
	_ = ws.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if err := ws.WriteMessage(websocket.TextMessage, msg); err != nil {
		t.Fatalf("write register: %v", err)
	}
	_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, data, err := ws.ReadMessage()
	_ = ws.SetReadDeadline(time.Time{})
	if err != nil {
		ws.Close()
		t.Fatalf("read ack: %v", err)
	}
	return string(data), ws
}

func authNonceSuffix(t *testing.T) string {
	t.Helper()
	n, err := auth.NewNonce()
	if err != nil {
		t.Fatal(err)
	}
	return n[:8]
}

// waitFenceGen 等到当前持有者 generation 变化（ack 先于 commit 写，Dial 返回后
// 需要给 commit 一点时间；fixture.waitAgents 看到旧 agent 时会提前返回）。
func waitFenceGen(t *testing.T, f *fixture, before uint64) (uint64, string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if gen, tok, ok := f.rs.Fence("agent"); ok && gen > before {
			return gen, tok
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("fence generation 未从 %d 前进", before)
	return 0, ""
}

func waitLogCount(t *testing.T, f *fixture, sub string, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if f.logs.count(sub) >= want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待日志 %q 达到 %d 次超时，实际 %d\n%s", sub, want, f.logs.count(sub), f.logs.dump())
}

func waitNoAgents(t *testing.T, f *fixture) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if len(f.rs.Agents()) == 0 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待旧隧道摘牌超时：%v", f.rs.Agents())
}

// 旧持有者（旧 token + 旧 generation）的关闭、注销、转发都必须被拒。
func TestFencingRejectsStaleHolderWrites(t *testing.T) {
	setFastRetire(t)
	f := newFixture(t, Config{})
	f.executor(echoHandler())
	gen1, tok1, ok := f.rs.Fence("agent")
	if !ok || gen1 == 0 || tok1 == "" {
		t.Fatalf("注册未分配 fencing 凭证：gen=%d token=%q", gen1, tok1)
	}

	// 同名新注册：旧隧道进入 drain，fence 必须单调前进且 token 换掉。
	f.executor(echoHandler())
	gen2, tok2, ok := f.rs.Fence("agent")
	if ok && gen2 == gen1 {
		gen2, tok2 = waitFenceGen(t, f, gen1)
	}
	if !ok || gen2 <= gen1 || tok2 == tok1 {
		t.Fatalf("新注册未换 fence：old=(%d,%s) new=(%d,%s)", gen1, tok1, gen2, tok2)
	}

	if f.rs.CloseTunnel("agent", tok1, gen1) {
		t.Fatal("旧持有者不应能关闭当前隧道")
	}
	if f.rs.Unregister("agent", tok1, gen1) {
		t.Fatal("旧持有者不应能注销当前名字")
	}
	if n := f.logs.count("FENCE-REJECT op=close"); n != 1 {
		t.Fatalf("旧关闭应记一条 FENCE-REJECT，实际 %d\n%s", n, f.logs.dump())
	}
	if n := f.logs.count("FENCE-REJECT op=unregister"); n != 1 {
		t.Fatalf("旧注销应记一条 FENCE-REJECT，实际 %d\n%s", n, f.logs.dump())
	}
	if g, tk, _ := f.rs.Fence("agent"); g != gen2 || tk != tok2 {
		t.Fatalf("旧持有者写回竟改了当前 fence：(%d,%s)", g, tk)
	}
	if code, body := f.get("/ping"); code != 200 || body != "pong" {
		t.Fatalf("旧写回被拒后当前隧道仍应服务，得到 %d %q", code, body)
	}

	// 转发流也要带 fence：拿旧凭证开流只能得到 503，不能落到新隧道。
	client, server := net.Pipe()
	defer client.Close()
	go f.rs.handleConn(server, "agent", fence{generation: gen1, token: tok1})
	fmt.Fprint(client, "GET /ping HTTP/1.1\r\nHost: x\r\n\r\n")
	buf := make([]byte, 64)
	_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
	n, err := client.Read(buf)
	if err != nil || !strings.HasPrefix(string(buf[:n]), "HTTP/1.1 503") {
		t.Fatalf("旧凭证转发应被 503 拒绝，得到 %q err=%v", buf[:n], err)
	}
	if n := f.logs.count("FENCE-REJECT op=forward"); n != 1 {
		t.Fatalf("旧凭证转发应记 FENCE-REJECT，实际 %d\n%s", n, f.logs.dump())
	}

	// 正确凭证仍然可以 compare-and-delete。
	if !f.rs.Unregister("agent", tok2, gen2) {
		t.Fatal("当前持有者应能注销名字")
	}
	waitNoAgents(t, f)
	if code, _ := f.get("/ping"); code != 503 {
		t.Fatalf("注销后应空载 503，得到 %d", code)
	}
}

// frp runID：不同实例同名拒绝；健康隧道上同实例重注册是 no-op。
func TestRunIDIdentityRejectsForeignInstanceAndNoopsHealthy(t *testing.T) {
	setFastRetire(t)
	f := newFixture(t, Config{})
	m1 := f.executorIdentity(Identity{RunID: "run-A", IDKey: "key-a"})
	gen1, tok1, _ := f.rs.Fence("agent")

	// 不同实例想顶替健康隧道：拒绝，健康隧道不动。
	if _, err := DialWithIdentity(context.Background(), f.regURL, "agent", testToken, "",
		Identity{RunID: "run-B", IDKey: "key-b"}, tunnel.Options{}); err == nil {
		t.Fatal("不同实例同名应被拒绝，却注册成功")
	}
	waitLogCount(t, f, "REGISTER-ID-REJECT", 1)
	if n := f.logs.count("REGISTER-ID-REJECT"); n != 1 {
		t.Fatalf("应记一条实例身份拒绝，实际 %d\n%s", n, f.logs.dump())
	}
	if g, tk, _ := f.rs.Fence("agent"); g != gen1 || tk != tok1 {
		t.Fatalf("拒绝后 fence 不应变化：(%d,%s)", g, tk)
	}
	if code, body := f.get("/ping"); code != 200 || body != "pong" {
		t.Fatalf("被拒后原隧道仍应服务：%d %q", code, body)
	}

	// 同实例在健康隧道上重注册：zrok 模式 no-op，key 不同也不会顶替。
	_, err := DialWithIdentity(context.Background(), f.regURL, "agent", testToken, "",
		Identity{RunID: "run-A", IDKey: "key-a-2"}, tunnel.Options{})
	if err == nil || !strings.Contains(err.Error(), ErrRegisterNoop.Error()) {
		t.Fatalf("健康隧道同实例重注册应 no-op，得到 err=%v", err)
	}
	waitLogCount(t, f, "REGISTER-NOOP", 1)
	if n := f.logs.count("REGISTER-NOOP"); n != 1 {
		t.Fatalf("应记一条 no-op，实际 %d\n%s", n, f.logs.dump())
	}
	if g, tk, _ := f.rs.Fence("agent"); g != gen1 || tk != tok1 {
		t.Fatalf("no-op 不应换 fence：(%d,%s)", g, tk)
	}
	if len(f.rs.Agents()) != 1 {
		t.Fatalf("no-op 不应增减 agent：%v", f.rs.Agents())
	}
	if code, body := f.get("/ping"); code != 200 || body != "pong" {
		t.Fatalf("no-op 后原隧道仍应服务：%d %q", code, body)
	}
	_ = m1
}

// NATS 模式：80 次同名重注册（同一个幂等键）= 1 次顶替 + 79 次去重；
// 期间没有任何 REPLACE 杀流。
func TestRegisterDedupeWindow80Reregistrations(t *testing.T) {
	setFastRetire(t)
	f := newFixture(t, Config{RegisterDedupeWindow: 2 * time.Minute})

	first := f.executorIdentity(Identity{RunID: "run-A", IDKey: "key-init"})
	first.Close()
	waitNoAgents(t, f)

	// 旧隧道已摘牌，同一新实例的第一次注册是真正的顶替。
	m2 := f.executorIdentity(Identity{RunID: "run-B", IDKey: "retry-key"})
	gen2, tok2, ok := f.rs.Fence("agent")
	if !ok || gen2 == 0 || tok2 == "" {
		t.Fatal("顶替后应有新的 fence")
	}

	for i := 0; i < 79; i++ {
		ack, ws := registerRaw(t, f, "run-B", "retry-key")
		ws.Close() // 去重 ack 之后 relay 已经关掉这条 WS
		if !strings.Contains(ack, "dedupe=1") || !strings.Contains(ack, "noop=1") {
			t.Fatalf("第 %d 次重注册应命中去重，得到 %q", i+2, ack)
		}
	}

	waitLogCount(t, f, "REGISTER-REPLACE", 1)
	waitLogCount(t, f, "REGISTER-DEDUP", 79)
	if n := f.logs.count("REGISTER-REPLACE"); n != 1 {
		t.Fatalf("80 次重注册应只有 1 次顶替，实际 %d\n%s", n, f.logs.dump())
	}
	if n := f.logs.count("REGISTER-DEDUP"); n != 79 {
		t.Fatalf("80 次重注册应有 79 次去重命中，实际 %d\n%s", n, f.logs.dump())
	}
	if n := f.logs.count("REGISTER-NOOP"); n != 0 {
		t.Fatalf("去重窗口内不应走健康 no-op 分支，实际 %d", n)
	}
	if g, tk, _ := f.rs.Fence("agent"); g != gen2 || tk != tok2 {
		t.Fatalf("去重不应换 fence：(%d,%s)", g, tk)
	}
	if drops := f.rs.StreamDrops(); drops != 0 {
		t.Fatalf("去重风暴不应杀流，StreamDrops=%d", drops)
	}
	if n := f.logs.count("RELAY-STREAM-DROP"); n != 0 {
		t.Fatalf("去重风暴不应杀流，STREAM-DROP=%d\n%s", n, f.logs.dump())
	}
	if code, body := f.get("/ping"); code != 200 || body != "pong" {
		t.Fatalf("风暴后当前隧道仍应服务：%d %q\n%s", code, body, f.logs.dump())
	}
	_ = m2
}
