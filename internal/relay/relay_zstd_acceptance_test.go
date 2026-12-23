package relay

// 验收（fail-first）：relay 数据面流级 zstd 的 flag 三态、双向 wire 下降、
// per-face 计数、旧客户端明文互通。脚本 scripts/acceptance/relay_zstd.sh 复跑。
//
// 实现前 Config.ZstdMode / Server.WireStats 不存在，本文件编译失败 = FAIL。

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/stickland1101/bridge/internal/auth"
	"github.com/stickland1101/bridge/internal/tunnel"
)

func relayZstdSample(n int) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"session","messages":[`)
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, `{"role":"assistant","seq":%d,"content":"tool result %d: /work/bridge/internal/relay/relay.go forwarded ok status=200 bytes=%d"},`, i, i, i*4096)
	}
	b.WriteString(`]}`)
	return b.Bytes()
}

func statsWire(t *testing.T, f *fixture) WireStats {
	t.Helper()
	resp, err := http.Get(f.httpURL + "/v1/stats")
	if err != nil {
		t.Fatalf("GET /v1/stats: %v", err)
	}
	defer resp.Body.Close()
	var view struct {
		Wire WireStats `json:"wire"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&view); err != nil {
		t.Fatalf("decode /v1/stats: %v", err)
	}
	return view.Wire
}

func postEcho(t *testing.T, f *fixture, payload []byte) []byte {
	t.Helper()
	resp, err := f.client().Post("http://"+f.backend+"/echo", "application/json", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("POST /echo: %v", err)
	}
	defer resp.Body.Close()
	got, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read echo: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("echo mismatch: got %d want %d", len(got), len(payload))
	}
	return got
}

func TestRelayZstdOnCompressesBothDirectionsAndCountsFaces(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "on"})
	m := f.executor(echoHandler())
	if !m.V2() {
		t.Fatal("new relay + new executor should negotiate v2")
	}
	payload := relayZstdSample(1 << 20)
	postEcho(t, f, payload)

	ws := f.rs.WireStats()
	if ws.Mode != "on" {
		t.Fatalf("mode=%q want on", ws.Mode)
	}
	for name, v := range map[string]uint64{
		"control_in": ws.ControlIn, "control_out": ws.ControlOut,
		"tunnel_in": ws.TunnelIn, "tunnel_out": ws.TunnelOut,
		"payload_in": ws.PayloadIn, "payload_out": ws.PayloadOut,
		"frames_in": ws.FramesIn, "frames_out": ws.FramesOut,
		"zstd_frames_in": ws.ZstdFramesIn, "zstd_frames_out": ws.ZstdFramesOut,
	} {
		if v == 0 {
			t.Fatalf("face %s missing (0) in %+v", name, ws)
		}
	}
	if ws.TunnelOut >= ws.ControlIn {
		t.Fatalf("request wire not compressed: tunnel_out=%d control_in=%d", ws.TunnelOut, ws.ControlIn)
	}
	if ws.TunnelIn >= ws.ControlOut {
		t.Fatalf("response wire not compressed: tunnel_in=%d control_out=%d", ws.TunnelIn, ws.ControlOut)
	}
	sw := statsWire(t, f)
	if sw.Mode != "on" || sw.TunnelOut != ws.TunnelOut || sw.TunnelIn != ws.TunnelIn ||
		sw.PayloadOut != ws.PayloadOut || sw.PayloadIn != ws.PayloadIn ||
		sw.ZstdFramesOut != ws.ZstdFramesOut || sw.ZstdStreams != ws.ZstdStreams {
		t.Fatalf("/v1/stats wire mismatch: %+v vs server %+v", sw, ws)
	}
	t.Logf("faces on: control_in=%d tunnel_out=%d payload_out=%d | tunnel_in=%d control_out=%d payload_in=%d | zstd_frames=%d/%d streams=%d",
		ws.ControlIn, ws.TunnelOut, ws.PayloadOut, ws.TunnelIn, ws.ControlOut, ws.PayloadIn, ws.ZstdFramesOut, ws.ZstdFramesIn, ws.ZstdStreams)
}

func TestRelayZstdShadowCountsWithoutChangingWire(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "shadow"})
	m := f.executor(echoHandler())
	if !m.V2() {
		t.Fatal("shadow keeps the existing v2 negotiation")
	}
	payload := relayZstdSample(512 << 10)
	postEcho(t, f, payload)

	ws := f.rs.WireStats()
	if ws.Mode != "shadow" {
		t.Fatalf("mode=%q want shadow", ws.Mode)
	}
	if ws.ZstdFramesOut != 0 || ws.ZstdFramesIn != 0 {
		t.Fatalf("shadow must not emit zstd frames: %+v", ws)
	}
	if ws.TunnelOut != ws.PayloadOut || ws.TunnelIn != ws.PayloadIn {
		t.Fatalf("shadow changed wire: tunnel_out=%d payload_out=%d tunnel_in=%d payload_in=%d",
			ws.TunnelOut, ws.PayloadOut, ws.TunnelIn, ws.PayloadIn)
	}
	if ws.ShadowCompressedOut == 0 || ws.ShadowCompressedOut >= ws.PayloadOut {
		t.Fatalf("shadow out estimate=%d payload_out=%d", ws.ShadowCompressedOut, ws.PayloadOut)
	}
	if ws.ShadowCompressedIn == 0 || ws.ShadowCompressedIn >= ws.PayloadIn {
		t.Fatalf("shadow in estimate=%d payload_in=%d", ws.ShadowCompressedIn, ws.PayloadIn)
	}
	t.Logf("faces shadow: payload_out=%d estimated_out=%d payload_in=%d estimated_in=%d",
		ws.PayloadOut, ws.ShadowCompressedOut, ws.PayloadIn, ws.ShadowCompressedIn)
}

func TestRelayZstdOffIsBaseline(t *testing.T) {
	f := newFixture(t, Config{})
	m := f.executor(echoHandler())
	if !m.V2() {
		t.Fatal("off mode keeps v2")
	}
	payload := relayZstdSample(256 << 10)
	postEcho(t, f, payload)

	ws := f.rs.WireStats()
	if ws.Mode != "off" {
		t.Fatalf("mode=%q want off", ws.Mode)
	}
	if ws.ZstdFramesOut != 0 || ws.ZstdFramesIn != 0 || ws.ShadowCompressedOut != 0 {
		t.Fatalf("off mode must be byte-identical baseline: %+v", ws)
	}
	if ws.TunnelOut != ws.ControlIn || ws.TunnelIn != ws.ControlOut {
		t.Fatalf("off mode faces should mirror: tunnel_out=%d control_in=%d tunnel_in=%d control_out=%d",
			ws.TunnelOut, ws.ControlIn, ws.TunnelIn, ws.ControlOut)
	}
}

// dialLegacyExecutor 复刻升级前执行端的注册握手：不带 zstd 能力字段。
func dialLegacyExecutor(t *testing.T, f *fixture) *tunnel.Mux {
	t.Helper()
	ws, _, err := websocket.DefaultDialer.Dial(f.regURL, nil)
	if err != nil {
		t.Fatalf("legacy dial: %v", err)
	}
	ts := fmt.Sprint(time.Now().Unix())
	nonce, err := auth.NewNonce()
	if err != nil {
		t.Fatalf("nonce: %v", err)
	}
	msg, _ := json.Marshal(map[string]any{
		"name": "agent", "ts": ts, "nonce": nonce,
		"sig": auth.Sign(testToken, ts, nonce, "REGISTER", "agent", "", ""),
	})
	if err := ws.WriteMessage(websocket.TextMessage, msg); err != nil {
		t.Fatalf("legacy register: %v", err)
	}
	_, data, err := ws.ReadMessage()
	if err != nil {
		t.Fatalf("legacy ack: %v", err)
	}
	ack := string(data)
	if !strings.HasPrefix(ack, "OK") {
		t.Fatalf("legacy ack=%q", ack)
	}
	if strings.Contains(ack, "zstd=") {
		t.Fatalf("legacy client must not receive zstd ack: %q", ack)
	}
	return tunnel.NewWithOptions(ws, true, fastPingOptions())
}

func TestRelayZstdOldClientInteroperatesPlaintext(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "on"})
	m := dialLegacyExecutor(t, f)
	srv := &http.Server{Handler: echoHandler()}
	go srv.Serve(tunnel.NewListener(m, "tunnel://agent"))
	t.Cleanup(func() { srv.Close(); m.Close() })
	f.waitAgents(1)

	if code, body := f.get("/ping"); code != 200 || body != "pong" {
		t.Fatalf("legacy plaintext through zstd-capable relay: %d %q", code, body)
	}
	payload := relayZstdSample(128 << 10)
	postEcho(t, f, payload)

	ws := f.rs.WireStats()
	if ws.ZstdFramesOut != 0 || ws.ZstdFramesIn != 0 {
		t.Fatalf("un-negotiated peer must stay plaintext: %+v", ws)
	}
	if ws.TunnelOut == 0 || ws.TunnelIn == 0 {
		t.Fatalf("plaintext faces not counted: %+v", ws)
	}
}
