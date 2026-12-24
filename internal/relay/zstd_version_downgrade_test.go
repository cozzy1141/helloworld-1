package relay

// 验收（fail-first，traffic 落地 1）：注册帧 version 字段、relay 回读
// zstd_negotiated/agent_version/zstd_version 显形、旧端明文降级机器行
// 告警（ZSTD-DOWNGRADE + backend_states.zstd_downgrade + agents_plaintext）。
// 实现前 Identity.Version / BackendStatus.AgentVersion 等不存在，编译失败 = FAIL。

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/auth"
	"github.com/stickland1101/bridge/internal/relayzstd"
	"github.com/stickland1101/bridge/internal/tunnel"
)

// waitLogLine 等日志行出现：agent 入表（waitAgents 可见）早于 REGISTER OK /
// ZSTD-DOWNGRADE 落日志，直接 find 会竞态读空。
func waitLogLine(t *testing.T, f *fixture, sub string) string {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if line := f.logs.find(sub); line != "" {
			return line
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("log %q not found:\n%s", sub, f.logs.dump())
	return ""
}

func backendStatus(t *testing.T, f *fixture, name string) BackendStatus {
	t.Helper()
	for _, bs := range f.rs.BackendStatuses() {
		if bs.Name == name {
			return bs
		}
	}
	t.Fatalf("backend %q absent from BackendStatuses: %+v", name, f.rs.BackendStatuses())
	return BackendStatus{}
}

// 新执行端：注册帧带 version + zstd=2，relay 回读三处显形且 frames>0。
func TestRegisterVersionAndZstdReadback(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "on"})
	m, err := DialWithIdentity(context.Background(), f.regURL, "agent", testToken, "",
		Identity{RunID: "run-v", IDKey: "idk-v", Version: "v9.9.9-test"}, fastPingOptions())
	if err != nil {
		t.Fatalf("register: %v", err)
	}
	srv := &http.Server{Handler: echoHandler()}
	go srv.Serve(tunnel.NewListener(m, "tunnel://agent"))
	t.Cleanup(func() { srv.Close(); m.Close() })
	f.waitAgents(1)

	bs := backendStatus(t, f, "agent")
	if !bs.AgentRegistered || !bs.ZstdNegotiated {
		t.Fatalf("backend status not negotiated: %+v", bs)
	}
	if bs.AgentVersion != "v9.9.9-test" {
		t.Fatalf("agent_version=%q want v9.9.9-test", bs.AgentVersion)
	}
	if bs.ZstdVersion != relayzstd.Version {
		t.Fatalf("zstd_version=%d want %d", bs.ZstdVersion, relayzstd.Version)
	}
	if bs.ZstdDowngrade != "" {
		t.Fatalf("zstd_downgrade=%q want empty when negotiated", bs.ZstdDowngrade)
	}
	agents := f.rs.Agents()
	if len(agents) != 1 || agents[0].Version != "v9.9.9-test" || !agents[0].ZstdNegotiated || agents[0].ZstdVersion != relayzstd.Version {
		t.Fatalf("agents readback: %+v", agents)
	}
	if line := waitLogLine(t, f, "REGISTER OK"); !strings.Contains(line, "version=v9.9.9-test") || !strings.Contains(line, "zstd=true") {
		t.Fatalf("REGISTER OK line missing version/zstd: %q", line)
	}
	if f.logs.count("ZSTD-DOWNGRADE") != 0 {
		t.Fatalf("negotiated peer must not downgrade-alert:\n%s", f.logs.dump())
	}

	postEcho(t, f, relayZstdSample(256<<10))
	ws := f.rs.WireStats()
	if ws.ZstdFramesIn == 0 || ws.ZstdFramesOut == 0 {
		t.Fatalf("frames>0 smoke failed: %+v", ws)
	}
	t.Logf("smoke frames in=%d out=%d tunnel_out=%d payload_out=%d", ws.ZstdFramesIn, ws.ZstdFramesOut, ws.TunnelOut, ws.PayloadOut)
}

// rawRegister 复刻任意版本执行端的注册帧，返回 ack 与 WS（调用方关闭）。
func rawRegister(t *testing.T, f *fixture, fields map[string]any) (string, *websocket.Conn) {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial(f.regURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	ts := fmt.Sprint(time.Now().Unix())
	nonce, err := auth.NewNonce()
	if err != nil {
		t.Fatal(err)
	}
	msg := map[string]any{
		"name": "agent", "ts": ts, "nonce": nonce,
		"sig": auth.Sign(testToken, ts, nonce, "REGISTER", "agent", "", ""),
		"mux": 2,
	}
	for k, v := range fields {
		msg[k] = v
	}
	raw, _ := json.Marshal(msg)
	if err := ws.WriteMessage(websocket.TextMessage, raw); err != nil {
		t.Fatalf("register write: %v", err)
	}
	_, data, err := ws.ReadMessage()
	if err != nil {
		t.Fatalf("ack read: %v", err)
	}
	return string(data), ws
}

// 旧执行端（不发 zstd/version）：明文降级必须机器行告警 + 状态显形，
// 不得静默 frames=0。
func TestLegacyPlaintextDowngradeMachineAlert(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "on"})
	m := dialLegacyExecutor(t, f)
	srv := &http.Server{Handler: echoHandler()}
	go srv.Serve(tunnel.NewListener(m, "tunnel://agent"))
	t.Cleanup(func() { srv.Close(); m.Close() })
	f.waitAgents(1)

	line := waitLogLine(t, f, "ZSTD-DOWNGRADE")
	for _, want := range []string{"name=agent", "reason=legacy-no-zstd", "declared_zstd=0", "action=plaintext"} {
		if !strings.Contains(line, want) {
			t.Fatalf("downgrade line %q missing %q\nlogs:\n%s", line, want, f.logs.dump())
		}
	}
	bs := backendStatus(t, f, "agent")
	if !bs.AgentRegistered || bs.ZstdNegotiated || bs.ZstdDowngrade != "legacy-no-zstd" || bs.AgentVersion != "" || bs.ZstdVersion != 0 {
		t.Fatalf("backend status downgrade readback: %+v", bs)
	}
	if n := f.rs.AgentsPlaintext(); n != 1 {
		t.Fatalf("AgentsPlaintext=%d want 1", n)
	}
	if n := f.rs.AgentsZstd(); n != 0 {
		t.Fatalf("AgentsZstd=%d want 0", n)
	}
	// /v1/stats 同名显形，keeper 只读 stats 也能判降级。
	resp, err := http.Get(f.httpURL + "/v1/stats")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var view struct {
		AgentsPlaintext int `json:"agents_plaintext"`
		AgentsZstd      int `json:"agents_zstd"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&view); err != nil {
		t.Fatal(err)
	}
	if view.AgentsPlaintext != 1 || view.AgentsZstd != 0 {
		t.Fatalf("/v1/stats plaintext/zstd = %d/%d want 1/0", view.AgentsPlaintext, view.AgentsZstd)
	}
}

// 声明未知 zstd 版本：同样降级告警，reason 区分；v1 旧 codec 仍协商。
func TestUnsupportedAndLegacyZstdVersionNegotiation(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "on"})
	ack, ws := rawRegister(t, f, map[string]any{"zstd": 99, "version": "vFuture"})
	defer ws.Close()
	if strings.Contains(ack, "zstd=") {
		t.Fatalf("unsupported zstd must not ack: %q", ack)
	}
	f.waitAgents(1)
	line := waitLogLine(t, f, "ZSTD-DOWNGRADE")
	if !strings.Contains(line, "reason=unsupported-zstd-version") || !strings.Contains(line, "declared_zstd=99") || !strings.Contains(line, "version=vFuture") {
		t.Fatalf("downgrade line: %q", line)
	}
	if bs := backendStatus(t, f, "agent"); bs.ZstdDowngrade != "unsupported-zstd-version" || bs.AgentVersion != "vFuture" {
		t.Fatalf("backend status: %+v", bs)
	}
	ws.Close()
	f.waitAgents(0)

	ack, ws2 := rawRegister(t, f, map[string]any{"zstd": relayzstd.LegacyVersion, "version": "vOldCodec"})
	defer ws2.Close()
	if !strings.Contains(ack, "zstd=1") {
		t.Fatalf("v1 executor ack=%q want zstd=1", ack)
	}
	f.waitAgents(1)
	bs := backendStatus(t, f, "agent")
	if !bs.ZstdNegotiated || bs.ZstdVersion != relayzstd.LegacyVersion || bs.ZstdDowngrade != "" || bs.AgentVersion != "vOldCodec" {
		t.Fatalf("v1 backend status: %+v", bs)
	}
}

// relay mode=off 是运维选择，不是降级：旧端注册不得告警。
func TestZstdOffLegacyNoDowngradeAlert(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "off"})
	m := dialLegacyExecutor(t, f)
	t.Cleanup(func() { m.Close() })
	f.waitAgents(1)
	if f.logs.count("ZSTD-DOWNGRADE") != 0 {
		t.Fatalf("mode=off must not downgrade-alert:\n%s", f.logs.dump())
	}
	if bs := backendStatus(t, f, "agent"); bs.ZstdDowngrade != "" {
		t.Fatalf("mode=off zstd_downgrade=%q want empty", bs.ZstdDowngrade)
	}
	if n := f.rs.AgentsPlaintext(); n != 0 {
		t.Fatalf("mode=off AgentsPlaintext=%d want 0", n)
	}
}
