package blobcas

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// 同一 1MB 工具结果写转录/session-git/ACP 三处，物理只存一份，读回逐字节一致。
func TestThreeCopiesOnePhysical(t *testing.T) {
	store, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	payload := strings.Repeat("tool-result-line abcdefghij 0123456789\n", 27000) // ~1.05MB
	mk := func(kind string) []byte {
		b, _ := json.Marshal(map[string]any{"kind": kind, "result": payload, "small": "x"})
		return b
	}
	var stored [][]byte
	for _, kind := range []string{"transcript", "session-git", "acp"} {
		out, err := ExtractLine(mk(kind), store)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(out, []byte("tool-result-line")) {
			t.Fatalf("%s: payload still inline", kind)
		}
		stored = append(stored, out)
	}
	stats, err := store.Stats()
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("payload=%d physical=%d chunks=%d manifests=%d storedLines=%d",
		len(payload), stats.PhysicalBytes, stats.Chunks, stats.Manifests, len(stored[0])*3)
	// 物理量必须远小于三份内联（3MB+），且小于单份明文（zstd+去重）
	if stats.PhysicalBytes > int64(len(payload))/2 {
		t.Fatalf("physical %d not << 3 copies %d", stats.PhysicalBytes, 3*len(payload))
	}
	for i, line := range stored {
		back, err := ExpandLine(line, store)
		if err != nil {
			t.Fatal(err)
		}
		var v struct {
			Result string `json:"result"`
		}
		if err := json.Unmarshal(back, &v); err != nil {
			t.Fatal(err)
		}
		if v.Result != payload {
			t.Fatalf("copy %d payload mismatch len=%d", i, len(v.Result))
		}
	}
}

// 双兼容：无 marker 的旧内联行原样返回；小字段不抽取。
func TestInlineCompatAndSmallFields(t *testing.T) {
	store, _ := Open(t.TempDir())
	old := []byte(`{"kind":"user","text":"hello"}`)
	out, err := ExtractLine(old, store)
	if err != nil || !bytes.Equal(out, old) {
		t.Fatalf("old line changed: %s err=%v", out, err)
	}
	back, err := ExpandLine(old, store)
	if err != nil || !bytes.Equal(back, old) {
		t.Fatalf("expand old line changed: %s err=%v", back, err)
	}
}

// CDC：大 blob 中间插入一小段，多数 chunk 复用（物理增量 << 全量）。
func TestCDCInsertReusesChunks(t *testing.T) {
	store, _ := Open(t.TempDir())
	var buf bytes.Buffer
	for i := 0; i < 20000; i++ {
		fmt.Fprintf(&buf, "line %06d %s\n", i, strings.Repeat("abcdefgh", 4))
	}
	base := buf.Bytes() // ~900KB 不可压缩性中等
	r1, err := store.Put(base)
	if err != nil {
		t.Fatal(err)
	}
	s1, _ := store.Stats()
	mod := append(append(append([]byte{}, base[:len(base)/2]...), []byte("INSERTED\n")...), base[len(base)/2:]...)
	r2, err := store.Put(mod)
	if err != nil {
		t.Fatal(err)
	}
	s2, _ := store.Stats()
	t.Logf("base=%d chunks1=%d chunks2=%d physical %d->%d delta=%d", len(base), len(r1.Chunks), len(r2.Chunks), s1.PhysicalBytes, s2.PhysicalBytes, s2.PhysicalBytes-s1.PhysicalBytes)
	if len(r1.Chunks) < 4 {
		t.Fatalf("expected CDC multi-chunk, got %d", len(r1.Chunks))
	}
	if s2.PhysicalBytes-s1.PhysicalBytes > int64(len(base))/4 {
		t.Fatalf("insert delta too big: %d", s2.PhysicalBytes-s1.PhysicalBytes)
	}
	got, err := store.Get(r2)
	if err != nil || !bytes.Equal(got, mod) {
		t.Fatalf("get mismatch err=%v", err)
	}
	// 幂等：重复 Put 物理零增长
	if _, err := store.Put(base); err != nil {
		t.Fatal(err)
	}
	s3, _ := store.Stats()
	if s3.PhysicalBytes != s2.PhysicalBytes {
		t.Fatalf("re-put grew physical %d->%d", s2.PhysicalBytes, s3.PhysicalBytes)
	}
}

// wire have/want：对端已有只发引用，没有发引用+字节，Resolve 还原一致。
func TestWireHaveWant(t *testing.T) {
	store, _ := Open(t.TempDir())
	payload := []byte(strings.Repeat("wire-payload ", 5000))
	ref, err := store.Put(payload)
	if err != nil {
		t.Fatal(err)
	}
	have := EncodeWire(ref, payload, func(string) bool { return true })
	if len(have.Data) != 0 {
		t.Fatal("have case must not carry data")
	}
	want := EncodeWire(ref, payload, func(string) bool { return false })
	if !bytes.Equal(want.Data, payload) {
		t.Fatal("want case must carry data")
	}
	got, err := ResolveWire(have, store)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("resolve have mismatch err=%v", err)
	}
}

// GC mark-sweep：无引用 blob 被回收，有引用保留。
func TestSweep(t *testing.T) {
	store, _ := Open(t.TempDir())
	keep, _ := store.Put([]byte(strings.Repeat("keep ", 5000)))
	drop, _ := store.Put([]byte(strings.Repeat("drop ", 5000)))
	removed, err := store.Sweep(map[string]bool{keep.Hash: true}, false)
	if err != nil {
		t.Fatal(err)
	}
	if removed == 0 {
		t.Fatal("sweep removed nothing")
	}
	if _, err := store.Get(keep); err != nil {
		t.Fatalf("keep lost: %v", err)
	}
	if _, err := store.Get(drop); err == nil {
		t.Fatal("drop still readable after sweep")
	}
}
