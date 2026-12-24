package sessionfile

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/blobcaswire"
)

// 转录接线真行（本地）：on 模式 append 后 zstd 日志内为 $blob 引用，
// KeepPlaintext 明文视图与 ForPush 均为展开原文；off/nil 恒内联。
func TestPullerBlobCASWiring(t *testing.T) {
	dir := t.TempDir()
	root := filepath.Join(dir, "cas")
	env := map[string]string{blobcaswire.EnvMode: "on", blobcaswire.EnvRoot: root}
	bw, err := blobcaswire.FromEnv(func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	local := filepath.Join(dir, "s.jsonl")
	p := &Puller{LocalPath: local, Zstd: true, KeepPlaintext: true, BlobCAS: bw}
	big := strings.Repeat("x", 20000)
	chunk := []byte(`{"type":"message","content":"` + big + `"}` + "\n")
	p.remote = append(p.remote, chunk...)
	p.off = int64(len(chunk))
	if err := p.ensureStore(); err != nil {
		t.Fatal(err)
	}
	if err := p.appendStore(chunk); err != nil {
		t.Fatal(err)
	}
	stored, err := p.store.ReadFrom(0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(stored, []byte(`"$blob":"sha256:`)) || bytes.Contains(stored, []byte(big)) {
		t.Fatalf("stored transcript not extracted: %s", stored[:160])
	}
	expanded, err := p.expandStored(stored)
	if err != nil || !bytes.Contains(expanded, []byte(big)) {
		t.Fatalf("expandStored: err=%v", err)
	}
	if st := p.BlobCASStats(); st.Mode != "on" || st.ExtractedLines != 1 {
		t.Fatalf("stats = %+v", st)
	}
	p.Close()
	// CAS 物理真行：manifest 存在。
	entries, _ := filepath.Glob(filepath.Join(root, "blobs", "*", "*.json"))
	if len(entries) != 1 {
		t.Fatalf("manifests = %d, want 1", len(entries))
	}
	if _, err := os.Stat(local + ".zst"); err != nil {
		t.Fatal(err)
	}
	// 默认 nil：恒内联、stats off。
	p2 := &Puller{LocalPath: filepath.Join(dir, "t.jsonl")}
	if out, err := p2.expandStored(chunk); err != nil || !bytes.Equal(out, chunk) {
		t.Fatalf("nil BlobCAS must be identity: err=%v", err)
	}
	if p2.BlobCASStats().Mode != "off" {
		t.Fatal("nil stats mode must be off")
	}
}
