package relayzstd_test

// 验收（fail-first，traffic 落地 1）：v2 流式持久上下文 + 窗口封顶 +
// v1 旧帧互通 + rawLen 上界。实现前 Config.Version/Window、
// LegacyVersion 不存在，本文件编译失败 = FAIL。

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"io"
	"testing"

	"github.com/klauspost/compress/zstd"

	"github.com/stickland1101/bridge/internal/relayzstd"
)

// 同一 chunk 分多次 Write：持久上下文下后续帧只发回引用，wire 远小于
// 逐帧独立 EncodeAll（每帧都要重发字面量+帧头）。frames>0 是冒烟判据。
func TestStreamContextPersistentAcrossFrames(t *testing.T) {
	cfg := relayzstd.Config{Level: 3, MaxFrame: 32 << 10}
	wire := &memConn{}
	wstats := relayzstd.NewStats()
	w := relayzstd.NewConn(wire, cfg, wstats)
	r := relayzstd.NewConn(wire, cfg, relayzstd.NewStats())

	chunk := bytes.Repeat([]byte("persistent context: /work/bridge/internal/relay/relay.go status=200; "), 64)
	const writes = 8
	for i := 0; i < writes; i++ {
		if _, err := w.Write(chunk); err != nil {
			t.Fatalf("write %d: %v", i, err)
		}
	}
	closeWrite(t, w)
	got, err := io.ReadAll(r)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if want := bytes.Repeat(chunk, writes); !bytes.Equal(got, want) {
		t.Fatalf("round trip mismatch: got %d want %d", len(got), len(want))
	}
	ws := wstats.Snapshot()
	if ws.ZstdFramesOut != writes {
		t.Fatalf("zstd_frames_out=%d want %d (frames>0 smoke)", ws.ZstdFramesOut, writes)
	}
	// 独立帧口径：每帧至少重发一遍模式字面量，8 帧 wire 不可能这么小。
	if ws.WireOut > uint64(len(chunk))/2 {
		t.Fatalf("wire_out=%d payload=%d: context not persistent across frames", ws.WireOut, ws.PayloadOut)
	}
	t.Logf("persistent: payload=%d wire=%d zstd_frames=%d", ws.PayloadOut, ws.WireOut, ws.ZstdFramesOut)
}

// v1 旧执行端帧（BRGZSTD1 + 逐帧独立 zstd frame）必须被新 reader 读通；
// 反之 v2 writer 的帧被 cfg.Version=1 的 reader 按 magic 自动识别读通。
func TestLegacyV1InteropBothWays(t *testing.T) {
	payload := acceptancePayload(128 << 10)
	for _, tc := range []struct {
		name      string
		writerVer int
		readerVer int
		wantMagic string
	}{
		{"v1-writer-new-reader", relayzstd.LegacyVersion, 0, "BRGZSTD1"},
		{"v2-writer-v1cfg-reader", 0, relayzstd.LegacyVersion, "BRGZSTD2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wire := &memConn{}
			wstats := relayzstd.NewStats()
			w := relayzstd.NewConn(wire, relayzstd.Config{Level: 3, MaxFrame: 32 << 10, Version: tc.writerVer}, wstats)
			r := relayzstd.NewConn(wire, relayzstd.Config{Level: 3, MaxFrame: 32 << 10, Version: tc.readerVer}, relayzstd.NewStats())
			if _, err := w.Write(payload); err != nil {
				t.Fatalf("write: %v", err)
			}
			closeWrite(t, w)
			if raw := wire.bytes(); !bytes.HasPrefix(raw, []byte(tc.wantMagic)) {
				t.Fatalf("wire magic=%q want prefix %q", raw[:8], tc.wantMagic)
			}
			got, err := io.ReadAll(r)
			if err != nil {
				t.Fatalf("read: %v", err)
			}
			if !bytes.Equal(got, payload) {
				t.Fatalf("round trip mismatch got %d want %d", len(got), len(payload))
			}
			if ws := wstats.Snapshot(); ws.ZstdFramesOut == 0 {
				t.Fatalf("zstd_frames_out=0: %+v", ws)
			}
		})
	}
}

// 窗口封顶：对端帧头声明 8MiB 窗口、本地 cap 1MiB 时必须拒绝解码
// （fail-open 计数），不得按对端窗口分配。
func TestWindowCapRejectsOversizeWindow(t *testing.T) {
	big := make([]byte, 4<<20)
	for i := range big {
		big[i] = byte(i / 4096)
	}
	var comp bytes.Buffer
	enc, err := zstd.NewWriter(&comp, zstd.WithWindowSize(8<<20), zstd.WithEncoderConcurrency(1))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := enc.Write(big); err != nil {
		t.Fatal(err)
	}
	if err := enc.Close(); err != nil {
		t.Fatal(err)
	}

	var wire bytes.Buffer
	wire.WriteString("BRGZSTD1")
	var hdr [13]byte
	hdr[0] = 1 // ZSTD
	binary.BigEndian.PutUint32(hdr[1:5], uint32(comp.Len()))
	binary.BigEndian.PutUint32(hdr[5:9], uint32(len(big)))
	binary.BigEndian.PutUint32(hdr[9:13], crc32.Checksum(big, crc32.MakeTable(crc32.Castagnoli)))
	wire.Write(hdr[:])
	wire.Write(comp.Bytes())

	src := &memConn{}
	_, _ = src.Write(wire.Bytes())
	rstats := relayzstd.NewStats()
	r := relayzstd.NewConn(src, relayzstd.Config{Level: 3, MaxFrame: 8 << 20, Window: 1 << 20}, rstats)
	got, _ := io.ReadAll(r)
	if bytes.Equal(got, big) {
		t.Fatalf("oversize-window frame decoded despite cap")
	}
	if rs := rstats.Snapshot(); rs.DecodeErrors == 0 {
		t.Fatalf("decode_errors=0, window cap not enforced: %+v", rs)
	}
}

// rawLen 上界：帧头声明 rawLen 远超 MaxFrame 时在分配前拒绝，
// 不得按 rawLen 分配/等待（zip-bomb 面）。
func TestRawLenBoundRejectsBeforeAlloc(t *testing.T) {
	var wire bytes.Buffer
	wire.WriteString("BRGZSTD2")
	var hdr [13]byte
	hdr[0] = 1
	binary.BigEndian.PutUint32(hdr[1:5], 16)
	binary.BigEndian.PutUint32(hdr[5:9], 1<<30)
	wire.Write(hdr[:])
	wire.Write(make([]byte, 16))

	src := &memConn{}
	_, _ = src.Write(wire.Bytes())
	r := relayzstd.NewConn(src, relayzstd.Config{Level: 3, MaxFrame: 32 << 10}, relayzstd.NewStats())
	if _, err := io.ReadAll(r); err == nil {
		t.Fatalf("rawLen=1GiB frame accepted with MaxFrame=32KiB")
	}
}
