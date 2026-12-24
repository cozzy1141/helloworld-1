package archive

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// CAS 增量 fail-first 夹具（流量落地 D）：
// have/want 按文件粒度 hash，只传变更 blob；同内容多路径/多 session 去重；
// CDC 分块只预留 Chunker 接口，一期 WholeFileChunker 必须可用。

func casManifest(entries ...WorkspaceManifestEntry) *WorkspaceManifest {
	m := &WorkspaceManifest{Manifest: entries}
	h, err := m.ComputeHash()
	if err != nil {
		panic(err)
	}
	m.Hash = h
	return m
}

func casEntry(path, content string) WorkspaceManifestEntry {
	sum := sha256.Sum256([]byte(content))
	return WorkspaceManifestEntry{LogicalPath: path, SHA256: hex.EncodeToString(sum[:]), Size: int64(len(content))}
}

func TestPlanCASOnlyChangedBlobsTransfer(t *testing.T) {
	have := casManifest(casEntry("a.txt", "aaa"), casEntry("b.txt", "bbb"), casEntry("gone.txt", "ggg"))
	want := casManifest(casEntry("a.txt", "aaa"), casEntry("b.txt", "BBB2"), casEntry("c.txt", "ccc"))
	plan, err := PlanCAS(have, want)
	if err != nil {
		t.Fatal(err)
	}
	if plan.WantFiles != 2 || plan.UnchangedFiles != 1 {
		t.Fatalf("want=2 unchanged=1 期望，实际 want=%d unchanged=%d", plan.WantFiles, plan.UnchangedFiles)
	}
	if len(plan.Delete) != 1 || plan.Delete[0] != "gone.txt" {
		t.Fatalf("delete 应为 [gone.txt]，实际 %v", plan.Delete)
	}
	// 上线 blob：b 的新内容 + c，共 4+3 字节；a 不传。
	if plan.WantBlobs != 2 || plan.WantBlobBytes != 7 {
		t.Fatalf("want blobs=2 bytes=7 期望，实际 blobs=%d bytes=%d", plan.WantBlobs, plan.WantBlobBytes)
	}
	if plan.TotalBytes != 10 || plan.UnchangedBytes != 3 {
		t.Fatalf("total=10 unchanged_bytes=3 期望，实际 total=%d unchanged=%d", plan.TotalBytes, plan.UnchangedBytes)
	}
}

func TestPlanCASDedupSameContentManyPaths(t *testing.T) {
	// 同内容三路径：have 已有一份 blob，另外两路径只需物化、不上线。
	have := casManifest(casEntry("x.bin", "same-content"))
	want := casManifest(
		casEntry("x.bin", "same-content"),
		casEntry("y.bin", "same-content"),
		casEntry("z.bin", "same-content"),
		casEntry("w.bin", "same-content"),
	)
	plan, err := PlanCAS(have, want)
	if err != nil {
		t.Fatal(err)
	}
	if plan.WantFiles != 3 {
		t.Fatalf("三条新路径需物化，实际 want_files=%d", plan.WantFiles)
	}
	if plan.WantBlobs != 0 || plan.WantBlobBytes != 0 {
		t.Fatalf("blob 已 have，上线应为 0，实际 blobs=%d bytes=%d", plan.WantBlobs, plan.WantBlobBytes)
	}
	if plan.BlobReusePaths != 3 || plan.DedupSavedBytes != plan.WantFileBytes {
		t.Fatalf("reuse=3 且去重省全部 want 字节，实际 reuse=%d saved=%d want_file_bytes=%d",
			plan.BlobReusePaths, plan.DedupSavedBytes, plan.WantFileBytes)
	}

	// have 为空时同内容也只上线一份 blob。
	plan2, err := PlanCAS(nil, want)
	if err != nil {
		t.Fatal(err)
	}
	if plan2.WantBlobs != 1 || plan2.WantBlobBytes != int64(len("same-content")) {
		t.Fatalf("空 have 同内容只传 1 blob，实际 blobs=%d bytes=%d", plan2.WantBlobs, plan2.WantBlobBytes)
	}
	if plan2.DedupSavedBytes != 3*int64(len("same-content")) {
		t.Fatalf("去重应省 3 份，实际 %d", plan2.DedupSavedBytes)
	}
}

func TestHaveSetUnionMultiSessionDedup(t *testing.T) {
	// 多 session 同仓：session A 推过 a/b，session B 推过 c；
	// 新 session 的 have = 两者并集，只剩 d 需要上线。
	sessA := casManifest(casEntry("a.txt", "aaa"), casEntry("b.txt", "bbb"))
	sessB := casManifest(casEntry("c.txt", "ccc"))
	hs, err := NewHaveSet(sessA, sessB)
	if err != nil {
		t.Fatal(err)
	}
	want := casManifest(
		casEntry("a.txt", "aaa"), casEntry("b.txt", "bbb"),
		casEntry("c.txt", "ccc"), casEntry("d.txt", "dddd"),
	)
	plan, err := hs.Plan(want)
	if err != nil {
		t.Fatal(err)
	}
	if plan.WantFiles != 1 || plan.WantBlobs != 1 || plan.WantBlobBytes != 4 {
		t.Fatalf("并集 have 后只传 d，实际 want_files=%d blobs=%d bytes=%d",
			plan.WantFiles, plan.WantBlobs, plan.WantBlobBytes)
	}
	if hs.BlobCount() != 3 {
		t.Fatalf("have blob 数应为 3，实际 %d", hs.BlobCount())
	}
}

func TestPlanCASRejectsInvalidManifest(t *testing.T) {
	bad := &WorkspaceManifest{Manifest: []WorkspaceManifestEntry{{LogicalPath: "../evil", SHA256: strings.Repeat("0", 64), Size: 1}}}
	if _, err := PlanCAS(nil, bad); err == nil {
		t.Fatal("非法 want manifest 必须报错")
	}
	if _, err := PlanCAS(bad, casManifest(casEntry("a.txt", "a"))); err == nil {
		t.Fatal("非法 have manifest 必须报错")
	}
}

func TestWholeFileChunkerInterface(t *testing.T) {
	var c Chunker = WholeFileChunker{}
	chunks, err := c.Chunk(context.Background(), strings.NewReader("hello cas"))
	if err != nil {
		t.Fatal(err)
	}
	if len(chunks) != 1 || chunks[0].Offset != 0 || chunks[0].Size != 9 {
		t.Fatalf("整文件应为 1 chunk，实际 %+v", chunks)
	}
	sum := sha256.Sum256([]byte("hello cas"))
	if chunks[0].Hash != hex.EncodeToString(sum[:]) {
		t.Fatalf("chunk hash 应为内容 sha256，实际 %s", chunks[0].Hash)
	}
	empty, err := c.Chunk(context.Background(), strings.NewReader(""))
	if err != nil || len(empty) != 1 || empty[0].Size != 0 {
		t.Fatalf("空文件应为 1 个 0 字节 chunk，实际 %+v err=%v", empty, err)
	}
}

func TestTarGzSubsetOnlyWantPaths(t *testing.T) {
	dir := t.TempDir()
	for rel, content := range map[string]string{
		"keep.txt": "keep", "sub/change.txt": "changed!", "sub/other.txt": "other",
	} {
		p := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var buf bytes.Buffer
	if err := TarGzSubset(&buf, dir, []string{"sub/change.txt"}, Options{}); err != nil {
		t.Fatal(err)
	}
	out := t.TempDir()
	n, err := ExtractTarGz(bytes.NewReader(buf.Bytes()), out)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("子集 tar 应只有 1 文件，实际 %d", n)
	}
	raw, err := os.ReadFile(filepath.Join(out, "sub", "change.txt"))
	if err != nil || string(raw) != "changed!" {
		t.Fatalf("子集内容不对: %q err=%v", raw, err)
	}
	if _, err := os.Stat(filepath.Join(out, "keep.txt")); !os.IsNotExist(err) {
		t.Fatalf("未变更文件不得进子集 tar: %v", err)
	}
	// 精确 would-be 字节与真实子集 tar 一致。
	exact, err := SubsetTarGzBytes(dir, []string{"sub/change.txt"}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if exact != int64(buf.Len()) {
		t.Fatalf("would-be 字节应等于子集 tar 实际字节 %d，实际 %d", buf.Len(), exact)
	}
	// want 路径在盘上消失必须报错点名，绝不静默少传。
	if err := TarGzSubset(&bytes.Buffer{}, dir, []string{"nope.txt"}, Options{}); err == nil ||
		!strings.Contains(err.Error(), "nope.txt") {
		t.Fatalf("缺失 want 路径必须报错点名，实际 %v", err)
	}
	// 越界路径拒绝。
	if err := TarGzSubset(&bytes.Buffer{}, dir, []string{"../evil"}, Options{}); err == nil {
		t.Fatal("越界 want 路径必须拒绝")
	}
}
