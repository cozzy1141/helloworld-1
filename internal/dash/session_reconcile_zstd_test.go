package dash

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/transcriptz"
)

// .jsonl.zst 与明文同口径判活；同 id 双格式只认 zst（陈旧明文 turn_end
// 不得盖掉 zst 的 live，反之亦然由 zst 尾决定）。
func TestScanTranscriptSessionsZstd(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	writeZst := func(name, content string) {
		w, err := transcriptz.OpenAppendWriter(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if err := w.Append([]byte(content)); err != nil {
			t.Fatal(err)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
	}
	// live zst
	writeZst("live1.jsonl.zst", "{\"k\":\"update\"}\n")
	// settled zst
	writeZst("done1.jsonl.zst", "{\"k\":\"turn_end\"}\n")
	// 双格式：明文 settled + zst live → live 且 deduped 计数
	if err := os.WriteFile(filepath.Join(dir, "both1.jsonl"),
		[]byte("{\"k\":\"turn_end\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeZst("both1.jsonl.zst", "{\"k\":\"update\"}\n")
	// 明文回归
	if err := os.WriteFile(filepath.Join(dir, "plain1.jsonl"),
		[]byte("{\"k\":\"update\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	tr := scanTranscriptSessions(dir, now, time.Hour, nil)
	if !tr.Known {
		t.Fatalf("scan not known: %+v", tr)
	}
	if tr.Live != 3 {
		t.Fatalf("live=%d want 3 (live1,both1,plain1): %+v", tr.Live, tr)
	}
	if tr.Settled != 1 {
		t.Fatalf("settled=%d want 1 (done1): %+v", tr.Settled, tr)
	}
	if tr.Deduped != 1 {
		t.Fatalf("deduped=%d want 1 (both1 plain skipped): %+v", tr.Deduped, tr)
	}
}
