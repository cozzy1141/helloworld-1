package relay

// 流量去重 fail-first：relay 计数按 stream kind 分账
// （acp/fs/exec/session-sync/push/health/unknown），各 kind 之和 == control 总量。

import (
	"bytes"
	"io"
	"net/http"
	"testing"
)

func TestRelayWireByKindSumsToControl(t *testing.T) {
	f := newFixture(t, Config{})
	f.executor(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(w, r.Body)
	}))

	post := func(path, kind string, payload []byte) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, "http://"+f.backend+path, bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		if kind != "" {
			req.Header.Set("X-Bridge-Stream-Kind", kind)
		}
		req.Close = true
		resp, err := f.client().Do(req)
		if err != nil {
			t.Fatalf("POST %s kind=%s: %v", path, kind, err)
		}
		got, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if !bytes.Equal(got, payload) {
			t.Fatalf("echo mismatch path=%s", path)
		}
	}

	post("/v1/fs/file", "session-sync", bytes.Repeat([]byte("t"), 4096))
	post("/v1/exec", "", bytes.Repeat([]byte("e"), 2048))       // 路径归类 exec
	post("/v1/fs/put", "", bytes.Repeat([]byte("p"), 1024))     // 路径归类 push
	post("/echo", "bogus-kind", bytes.Repeat([]byte("u"), 512)) // 非白名单 -> unknown
	post("/v1/health", "", nil)                                 // health

	ws := f.rs.WireStats()
	if len(ws.ByKind) == 0 {
		t.Fatalf("ByKind 缺失: %+v", ws)
	}
	var sumIn, sumOut, sumStreams uint64
	for k, v := range ws.ByKind {
		sumIn += v.In
		sumOut += v.Out
		sumStreams += v.Streams
		t.Logf("kind=%s streams=%d in=%d out=%d", k, v.Streams, v.In, v.Out)
	}
	if sumIn != ws.ControlIn || sumOut != ws.ControlOut {
		t.Fatalf("kind 分账和 != control 总量: in %d vs %d, out %d vs %d",
			sumIn, ws.ControlIn, sumOut, ws.ControlOut)
	}
	if sumStreams != ws.Streams {
		t.Fatalf("kind streams 和 %d != 总 streams %d", sumStreams, ws.Streams)
	}
	for _, k := range []string{"session-sync", "exec", "push", "health", "unknown"} {
		v, ok := ws.ByKind[k]
		if !ok || v.Streams == 0 {
			t.Fatalf("kind %s 未分账: %+v", k, ws.ByKind)
		}
	}
	if ws.ByKind["session-sync"].In <= 4096 || ws.ByKind["session-sync"].Out <= 4096 {
		t.Fatalf("session-sync 字节应含 payload+头: %+v", ws.ByKind["session-sync"])
	}
	if _, ok := ws.ByKind["bogus-kind"]; ok {
		t.Fatal("非白名单 kind 不得建账（防 face 爆炸）")
	}
}
