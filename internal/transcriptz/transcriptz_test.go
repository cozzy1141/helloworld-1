package transcriptz

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/klauspost/compress/zstd"
)

func TestLogAppendReadOffsetVerify(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "t.jsonl.zst")
	l, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	a := []byte("{\"a\":1}\n{\"a\":2}\n")
	b := bytes.Repeat([]byte("{\"b\":\"0123456789\"}\n"), 1000)
	if err := l.Append(a); err != nil {
		t.Fatal(err)
	}
	if err := l.Append(b); err != nil {
		t.Fatal(err)
	}
	if got := l.Offset(); got != int64(len(a)+len(b)) {
		t.Fatalf("offset=%d want %d", got, len(a)+len(b))
	}
	got, err := l.ReadFrom(0, 0)
	if err != nil {
		t.Fatal(err)
	}
	full := append(append([]byte(nil), a...), b...)
	if !bytes.Equal(got, full) {
		t.Fatal("round trip mismatch")
	}
	mid := int64(len(a) + 7)
	got, err = l.ReadFrom(mid, 11)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, full[mid:mid+11]) {
		t.Fatalf("offset read=%q want %q", got, full[mid:mid+11])
	}
	st, err := l.Verify()
	if err != nil {
		t.Fatal(err)
	}
	if st.RawBytes != int64(len(full)) || st.Frames != 2 || st.Ratio <= 0 || st.Ratio >= 1 {
		t.Fatalf("stats=%+v", st)
	}
	dst := filepath.Join(dir, "out.jsonl")
	if err := l.Materialize(dst); err != nil {
		t.Fatal(err)
	}
	disk, err := os.ReadFile(dst)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(disk, full) {
		t.Fatal("materialized mismatch")
	}
}

func TestLogDetectsCorruption(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "t.zst")
	l, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Append([]byte("hello world\n")); err != nil {
		t.Fatal(err)
	}
	l.Close()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	b[len(b)-1] ^= 0xff
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	l2, err := Open(path)
	if err == nil {
		defer l2.Close()
		if _, err := l2.Verify(); err == nil {
			t.Fatal("corruption not detected")
		}
	}
}

func TestLogRepairsTornTail(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "t.zst")
	l, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Append([]byte("one\n")); err != nil {
		t.Fatal(err)
	}
	l.Close()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write([]byte{0, 0, 0, 80, '{'}); err != nil {
		t.Fatal(err)
	}
	f.Close()
	l2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer l2.Close()
	got, err := l2.ReadFrom(0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "one\n" {
		t.Fatalf("got %q", got)
	}
	if err := l2.Append([]byte("two\n")); err != nil {
		t.Fatal(err)
	}
	st, err := l2.Verify()
	if err != nil {
		t.Fatal(err)
	}
	if st.RawBytes != 8 {
		t.Fatalf("raw=%d", st.RawBytes)
	}
}

func TestDecompressAllPlainZstd(t *testing.T) {
	enc, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer enc.Close()
	payload := enc.EncodeAll([]byte("plain\n"), nil)
	got, err := DecompressAll(payload)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "plain\n" {
		t.Fatalf("got %q", got)
	}
}

func TestTruncatePreservesMarkersAndBoundsToolText(t *testing.T) {
	dir := t.TempDir()
	p, err := NewProcessor(TruncateConfig{MaxBytes: 300, MaxBytesSource: "test:explicit", ReviewAtBytes: 300, HeadBytes: 100, TailBytes: 50, ArtifactDir: filepath.Join(dir, "art")})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	big := strings.Repeat("abcdefghij", 200)
	tool := `{"k":"update","p":{"sessionUpdate":"tool_call_update","toolCallId":"tc1","content":[{"type":"content","content":{"type":"text","text":"` + big + `"}}]}}` + "\n"
	out, err := p.Process([]byte(tool))
	if err != nil {
		t.Fatal(err)
	}
	if len(out) >= len(tool) {
		t.Fatalf("not truncated: in=%d out=%d", len(tool), len(out))
	}
	if !strings.Contains(string(out), "bridge-truncated") || !strings.Contains(string(out), "ref=artifact:") {
		t.Fatalf("missing marker: %s", out)
	}
	out2, err := p.Process([]byte(tool))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out2), "bridge-repeat") {
		t.Fatalf("repeat not deduped: %s", out2)
	}
	grown := strings.Replace(tool, big, big+"TAIL", 1)
	out3, err := p.Process([]byte(grown))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out3), "bridge-delta") || !strings.Contains(string(out3), "TAIL") {
		t.Fatalf("growth not delta: %s", out3)
	}
	for _, line := range []string{
		`{"k":"marker","marker":"LANE-DONE","text":"` + big + `"}` + "\n",
		`{"k":"update","p":{"sessionUpdate":"tool_call_update","content":[{"type":"content","content":{"type":"text","text":"SMOKE ` + big + `"}}]}}` + "\n",
	} {
		got, err := p.Process([]byte(line))
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != line {
			t.Fatalf("marker/smoke changed:\n got %s\nwant %s", got, line)
		}
	}
	st := p.Stats()
	if st.Truncated == 0 || st.Deduped == 0 || st.Delta == 0 || st.ToolShare() == 0 {
		t.Fatalf("stats=%+v", st)
	}
}

// 0=不限：不设帽时大工具结果原样落盘（旧实现默认 8KB 估算帽，此夹具红）。
func TestTruncateZeroMeansUnlimited(t *testing.T) {
	p, err := NewProcessor(TruncateConfig{})
	if err != nil {
		t.Fatal(err)
	}
	big := strings.Repeat("z", 20<<10)
	line := `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"` + big + `"}}]}}}` + "\n"
	out, err := p.ProcessLine([]byte(line))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(out), "bridge-truncated") {
		t.Fatalf("0=不限时不应截断，out len=%d", len(out))
	}
	if !strings.Contains(string(out), big) {
		t.Fatalf("大工具结果应原样保留，out len=%d", len(out))
	}
}

// 正阈值必须带来源与复审触发：禁止估算帽。
func TestTruncateCapRequiresSourceAndReview(t *testing.T) {
	if _, err := NewProcessor(TruncateConfig{MaxBytes: 1024}); err == nil {
		t.Fatal("没有来源的阈值应被拒绝")
	}
	if _, err := NewProcessor(TruncateConfig{MaxBytes: 1024, MaxBytesSource: "test"}); err == nil {
		t.Fatal("没有复审触发的阈值应被拒绝")
	}
	if _, err := NewProcessor(TruncateConfig{MaxBytes: 1024, MaxBytesSource: "test", ReviewAtBytes: 1024}); err != nil {
		t.Fatalf("带来源与复审触发应通过：%v", err)
	}
}
