package relayzstd_test

// 验收（fail-first）：流级 zstd 的压缩比、双向流式、断连/半帧、已压缩直通、
// 延迟预算。脚本 scripts/acceptance/relay_zstd.sh 独立复跑。
//
// 这些断言在实现存在之前会编译失败（relayzstd 包/API 尚未落地），这就是
// 本 lane 的 FAIL 证据；实现后同一脚本必须 PASS。

import (
	"bytes"
	"fmt"
	"io"
	"math/rand"
	"net"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/relayzstd"
)

// memConn 是测试用的内存 net.Conn：Write 追加，Read 消费；无并发时序噪声。
type memConn struct {
	mu     sync.Mutex
	buf    bytes.Buffer
	closed bool
}

func (c *memConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.buf.Len() == 0 {
		if c.closed {
			return 0, io.EOF
		}
		return 0, io.EOF
	}
	return c.buf.Read(p)
}

func (c *memConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return 0, net.ErrClosed
	}
	return c.buf.Write(p)
}

func (c *memConn) Close() error {
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	return nil
}

func (c *memConn) LocalAddr() net.Addr                { return memAddr("local") }
func (c *memConn) RemoteAddr() net.Addr               { return memAddr("remote") }
func (c *memConn) SetDeadline(t time.Time) error      { return nil }
func (c *memConn) SetReadDeadline(t time.Time) error  { return nil }
func (c *memConn) SetWriteDeadline(t time.Time) error { return nil }

func (c *memConn) bytes() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.buf.Bytes()...)
}

type memAddr string

func (a memAddr) Network() string { return "mem" }
func (a memAddr) String() string  { return string(a) }

type closeWriter interface{ CloseWrite() error }

func closeWrite(t *testing.T, c net.Conn) {
	t.Helper()
	cw, ok := c.(closeWriter)
	if !ok {
		t.Fatalf("%T does not implement CloseWrite", c)
	}
	if err := cw.CloseWrite(); err != nil {
		t.Fatalf("CloseWrite: %v", err)
	}
}

// acceptancePayload 模拟会话 JSON + 工具结果：重复字段名、路径、日志文本、
// 少量数字。真实租约会话载荷以这类内容为主。
func acceptancePayload(n int) []byte {
	var b bytes.Buffer
	b.WriteString(`{"type":"session","id":"01JRELAY","messages":[`)
	for i := 0; b.Len() < n; i++ {
		fmt.Fprintf(&b, `{"role":"assistant","seq":%d,"content":"tool result line %d: /work/bridge/internal/relay/relay.go: stream forwarded ok; status=200; bytes=%d"},`, i, i, i*1024)
		fmt.Fprintf(&b, `{"role":"tool","seq":%d,"content":"%s"},`, i, "diff --git a/internal/relay/relay.go b/internal/relay/relay.go\n+func handleConn() { /* forward bytes unchanged */ }\n")
	}
	b.WriteString(`],"usage":{"input_tokens":12345,"output_tokens":678}}`)
	return b.Bytes()
}

func incompressiblePayload(n int) []byte {
	r := rand.New(rand.NewSource(7))
	p := make([]byte, n)
	r.Read(p)
	return p
}

func TestAcceptanceRoundTripCompressionRatio(t *testing.T) {
	cfg := relayzstd.Config{Level: 3, MaxFrame: 32 << 10}
	wraw, rraw := &memConn{}, &memConn{}
	wstats, rstats := relayzstd.NewStats(), relayzstd.NewStats()
	w := relayzstd.NewConn(wraw, cfg, wstats)
	r := relayzstd.NewConn(rraw, cfg, rstats)

	payload := acceptancePayload(1 << 20)
	if _, err := w.Write(payload); err != nil {
		t.Fatalf("write: %v", err)
	}
	closeWrite(t, w)
	got, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("round trip mismatch: got %d want %d", len(got), len(payload))
	}
	ws := wstats.Snapshot()
	if ws.PayloadOut != uint64(len(payload)) {
		t.Fatalf("payload_out=%d want %d", ws.PayloadOut, len(payload))
	}
	if ws.WireOut == 0 || ws.WireOut >= ws.PayloadOut {
		t.Fatalf("compressible wire_out=%d payload_out=%d, want smaller", ws.WireOut, ws.PayloadOut)
	}
	ratio := float64(ws.WireOut) / float64(ws.PayloadOut)
	t.Logf("compression sample: payload=%d wire=%d ratio=%.4f frames=%d zstd=%d raw=%d",
		ws.PayloadOut, ws.WireOut, ratio, ws.FramesOut, ws.ZstdFramesOut, ws.RawFramesOut)
	if ratio > 0.60 {
		t.Fatalf("ratio %.4f > 0.60 (样本：1MiB 会话 JSON + 工具结果)", ratio)
	}
	if rs := rstats.Snapshot(); rs.PayloadIn != uint64(len(payload)) {
		t.Fatalf("payload_in=%d want %d", rs.PayloadIn, len(payload))
	}
}

func TestAcceptanceIncompressibleStaysRawWithoutExpansion(t *testing.T) {
	cfg := relayzstd.Config{Level: 3, MaxFrame: 32 << 10}
	wraw, rraw := &memConn{}, &memConn{}
	wstats := relayzstd.NewStats()
	w := relayzstd.NewConn(wraw, cfg, wstats)
	r := relayzstd.NewConn(rraw, cfg, relayzstd.NewStats())

	payload := incompressiblePayload(256 << 10)
	if _, err := w.Write(payload); err != nil {
		t.Fatalf("write: %v", err)
	}
	closeWrite(t, w)
	got, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("round trip mismatch")
	}
	ws := wstats.Snapshot()
	if ws.RawFramesOut == 0 {
		t.Fatalf("incompressible payload should use raw frames: %+v", ws)
	}
	// 每帧 13 字节头；无压缩收益时不得再膨胀。
	if max := ws.PayloadOut + 13*ws.FramesOut; ws.WireOut > max {
		t.Fatalf("wire_out=%d exceeds raw+header bound %d", ws.WireOut, max)
	}
}

func TestAcceptanceAlreadyCompressedPassesThrough(t *testing.T) {
	cfg := relayzstd.Config{Level: 3, MaxFrame: 32 << 10}
	wraw, rraw := &memConn{}, &memConn{}
	wstats := relayzstd.NewStats()
	w := relayzstd.NewConn(wraw, cfg, wstats)
	r := relayzstd.NewConn(rraw, cfg, relayzstd.NewStats())

	// zstd magic + 不可压缩内容：模拟 transcript zstd(8370) 这类已压缩载荷。
	payload := append([]byte{0x28, 0xb5, 0x2f, 0xfd}, incompressiblePayload(64<<10)...)
	if _, err := w.Write(payload); err != nil {
		t.Fatalf("write: %v", err)
	}
	closeWrite(t, w)
	got, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("already-compressed payload changed")
	}
	ws := wstats.Snapshot()
	if ws.ZstdFramesOut != 0 || ws.RawFramesOut == 0 || ws.SkippedAlreadyCompressed == 0 {
		t.Fatalf("already compressed should bypass zstd: %+v", ws)
	}
}

func TestAcceptanceTruncatedStreamKeepsCompleteFrames(t *testing.T) {
	cfg := relayzstd.Config{Level: 3, MaxFrame: 8 << 10}
	src := &memConn{}
	w := relayzstd.NewConn(src, cfg, relayzstd.NewStats())
	first := bytes.Repeat([]byte("complete-frame-1;"), 1024)
	second := bytes.Repeat([]byte("partial-frame-2;"), 1024)
	if _, err := w.Write(first); err != nil {
		t.Fatalf("write first: %v", err)
	}
	if _, err := w.Write(second); err != nil {
		t.Fatalf("write second: %v", err)
	}
	closeWrite(t, w)
	wire := src.bytes()
	if len(wire) < 20 {
		t.Fatalf("wire too short: %d", len(wire))
	}
	truncated := wire[:len(wire)-5] // 切在最后一帧中间

	rstats := relayzstd.NewStats()
	src2 := &memConn{}
	_, _ = src2.Write(truncated)
	r := relayzstd.NewConn(src2, cfg, rstats)
	got, err := io.ReadAll(r)
	if err == nil {
		t.Fatalf("truncated stream should report an error, got %d bytes", len(got))
	}
	if len(got) < len(first) {
		t.Fatalf("complete frames before truncation lost: got %d want >= %d", len(got), len(first))
	}
	if !bytes.HasPrefix(got, first) {
		t.Fatalf("complete frame content corrupted")
	}
	rs := rstats.Snapshot()
	if rs.Truncated == 0 {
		t.Fatalf("truncated counter not incremented: %+v", rs)
	}
	t.Logf("truncation: delivered=%d err=%v truncated=%d", len(got), err, rs.Truncated)
}

func TestAcceptanceStreamsBeforeClose(t *testing.T) {
	cfg := relayzstd.Config{Level: 3, MaxFrame: 32 << 10}
	aRaw, bRaw := net.Pipe()
	a := relayzstd.NewConn(aRaw, cfg, relayzstd.NewStats())
	b := relayzstd.NewConn(bRaw, cfg, relayzstd.NewStats())
	defer a.Close()
	defer b.Close()

	msg := []byte("early-bytes-before-close")
	done := make(chan error, 1)
	go func() {
		_, err := a.Write(msg)
		done <- err
	}()
	_ = b.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, len(msg))
	if _, err := io.ReadFull(b, buf); err != nil {
		t.Fatalf("read before writer close: %v", err)
	}
	if !bytes.Equal(buf, msg) {
		t.Fatalf("got %q want %q", buf, msg)
	}
	if err := <-done; err != nil {
		t.Fatalf("write: %v", err)
	}
	closeWrite(t, a)
}

func TestAcceptanceLatencyBudget(t *testing.T) {
	cfg := relayzstd.Config{Level: 3, MaxFrame: 32 << 10}
	aRaw, bRaw := net.Pipe()
	a := relayzstd.NewConn(aRaw, cfg, relayzstd.NewStats())
	b := relayzstd.NewConn(bRaw, cfg, relayzstd.NewStats())
	defer a.Close()
	defer b.Close()

	frame := acceptancePayload(16 << 10)[:16<<10]
	const rounds = 200
	lat := make([]time.Duration, 0, rounds)
	buf := make([]byte, len(frame))
	for i := 0; i < rounds; i++ {
		start := time.Now()
		done := make(chan error, 1)
		go func() {
			_, err := a.Write(frame)
			done <- err
		}()
		if _, err := io.ReadFull(b, buf); err != nil {
			t.Fatalf("round %d read: %v", i, err)
		}
		if err := <-done; err != nil {
			t.Fatalf("round %d write: %v", i, err)
		}
		lat = append(lat, time.Since(start))
	}
	sort.Slice(lat, func(i, j int) bool { return lat[i] < lat[j] })
	p50 := lat[len(lat)*50/100]
	p99 := lat[len(lat)*99/100]
	t.Logf("latency per 16KiB round trip: p50=%s p99=%s max=%s (n=%d)", p50, p99, lat[len(lat)-1], len(lat))
	// 预算：单帧端到端 p99 不超过 50ms（流式分帧，不等整包）。
	if p99 > 50*time.Millisecond {
		t.Fatalf("p99=%s exceeds 50ms budget", p99)
	}
}

func TestAcceptanceShadowMeasuresWithoutChangingWire(t *testing.T) {
	cfg := relayzstd.Config{Level: 3, MaxFrame: 32 << 10}
	raw := &memConn{}
	stats := relayzstd.NewStats()
	shadow := relayzstd.NewShadow(raw, cfg, stats)

	payload := acceptancePayload(256 << 10)
	if _, err := shadow.Write(payload); err != nil {
		t.Fatalf("shadow write: %v", err)
	}
	if got := raw.bytes(); !bytes.Equal(got, payload) {
		t.Fatalf("shadow changed wire bytes: got %d want %d", len(got), len(payload))
	}
	ss := stats.Snapshot()
	if ss.ShadowOut == 0 || ss.ShadowOut >= ss.PayloadOut {
		t.Fatalf("shadow compressed estimate out=%d payload=%d", ss.ShadowOut, ss.PayloadOut)
	}
	ratio := float64(ss.ShadowOut) / float64(ss.PayloadOut)
	t.Logf("shadow sample: payload=%d estimated=%d ratio=%.4f", ss.PayloadOut, ss.ShadowOut, ratio)

	// 反方向：底层写入明文，shadow Read 原样返回并估算压缩后大小。
	in := &memConn{}
	_, _ = in.Write(payload)
	sh2 := relayzstd.NewShadow(in, cfg, stats)
	got, err := io.ReadAll(sh2)
	if err != nil {
		t.Fatalf("shadow read: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("shadow read changed bytes")
	}
	if ss2 := stats.Snapshot(); ss2.ShadowIn == 0 {
		t.Fatalf("shadow in estimate missing: %+v", ss2)
	}
}
