package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// session-git blob-cas 接线真行（本地）：BRIDGE_BLOB_CAS=on 时快照落盘
// 大字段为 $blob 引用，latestControlPlaneSnapshot 读回展开原文；
// 默认 off 时落盘恒内联。
func TestSessionGitBlobCASWiring(t *testing.T) {
	home := t.TempDir()
	root := filepath.Join(t.TempDir(), "cas")
	t.Setenv("HOME", home)
	t.Setenv("BRIDGE_BLOB_CAS", "on")
	t.Setenv("BRIDGE_BLOB_CAS_ROOT", root)
	blobCASOnce = sync.Once{}
	blobCASInst = nil
	t.Cleanup(func() { blobCASOnce = sync.Once{}; blobCASInst = nil })

	big := strings.Repeat("d", 30000)
	snap := &gitSnapshot{Head: "abc", Diff: big, At: time.Now().Unix()}
	stats := writeGitSnapshot("trace-blobcas", "sid-blobcas", snap)
	if stats.Fallback != "" {
		t.Fatalf("fallback: %s", stats.Fallback)
	}
	dir, err := sessionGitDirPath()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, snapshotFileKey("trace-blobcas", "")+".json"))
	if err != nil {
		// latest 文件名按 trace/sid 规则，找不到就扫目录
		entries, _ := filepath.Glob(filepath.Join(dir, "*.json"))
		if len(entries) == 0 {
			t.Fatalf("no snapshot file in %s: %v", dir, err)
		}
		raw, err = os.ReadFile(entries[0])
		if err != nil {
			t.Fatal(err)
		}
	}
	if !bytes.Contains(raw, []byte(`"$blob":"sha256:`)) || bytes.Contains(raw, []byte(big)) {
		t.Fatalf("snapshot on disk not extracted (%d bytes)", len(raw))
	}
	got, _ := latestControlPlaneSnapshot("trace-blobcas", "sid-blobcas")
	if got == nil || got.Diff != big {
		t.Fatalf("restore expand failed: %+v", got)
	}
	entries, _ := filepath.Glob(filepath.Join(root, "blobs", "*", "*.json"))
	if len(entries) != 1 {
		t.Fatalf("manifests = %d, want 1", len(entries))
	}
}
