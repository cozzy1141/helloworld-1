package client

import (
	"bytes"
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/archive"
)

// CAS 子集传输冒烟：真实 spool + HTTP put，只上线变更文件，
// 解包结果只有子集；空 paths 不发请求。
func TestPushFilesStreamSubsetOnly(t *testing.T) {
	src := writeTree(t, map[string]string{
		"a.txt":     "unchanged",
		"sub/b.txt": "changed-content",
	})
	t.Setenv("BRIDGE_SYNC_SPOOL_DIR", t.TempDir())
	cap := &putCapture{}
	srv := httptest.NewServer(cap.handler(t, true))
	defer srv.Close()
	c := New(Backend{Name: "t", URL: srv.URL})

	size, err := c.PushFilesStream(context.Background(), src, "/work/cas", []string{"sub/b.txt"}, 0)
	if err != nil {
		t.Fatal(err)
	}
	_, n, contentL, chunked, calls, body := cap.snapshot()
	if calls != 1 || size != n || size != contentL || chunked {
		t.Fatalf("子集 put 协议不对 calls=%d size=%d n=%d cl=%d chunked=%v", calls, size, n, contentL, chunked)
	}
	out := t.TempDir()
	count, err := archive.ExtractTarGz(bytes.NewReader(body), out)
	if err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("子集应只有 1 文件，实际 %d", count)
	}
	raw, err := os.ReadFile(filepath.Join(out, "sub", "b.txt"))
	if err != nil || string(raw) != "changed-content" {
		t.Fatalf("子集内容不对 %q err=%v", raw, err)
	}
	if _, err := os.Stat(filepath.Join(out, "a.txt")); !os.IsNotExist(err) {
		t.Fatalf("未变更文件不得上线: %v", err)
	}

	// 空 paths：不造包、不发请求。
	size, err = c.PushFilesStream(context.Background(), src, "/work/cas", nil, 0)
	if err != nil || size != 0 {
		t.Fatalf("空子集应返回 0,nil 实际 %d,%v", size, err)
	}
	if _, _, _, _, calls, _ := cap.snapshot(); calls != 1 {
		t.Fatalf("空子集不得发请求 calls=%d", calls)
	}
}
