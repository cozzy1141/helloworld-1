package dispatch

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/transcriptz"
)

// .jsonl.zst 活跃压缩格式经 InspectTranscript 透明读取，与明文一致。
func TestInspectTranscriptZstdTransparent(t *testing.T) {
	dir := t.TempDir()
	tx := filepath.Join(dir, "t.jsonl")
	writeTranscript(t, tx, 2, "end_turn")
	plain, err := InspectTranscript(tx)
	if err != nil || !plain.Exists || plain.Compressed {
		t.Fatalf("明文检查 = %+v err=%v", plain, err)
	}
	raw, err := os.ReadFile(tx)
	if err != nil {
		t.Fatal(err)
	}
	w, err := transcriptz.OpenAppendWriter(tx + ".zst")
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Append(raw); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	os.Remove(tx)
	got, err := InspectTranscript(tx)
	if err != nil || !got.Exists || !got.Compressed {
		t.Fatalf("zst 检查 = %+v err=%v", got, err)
	}
	if got.Lines != plain.Lines || got.Turns != plain.Turns ||
		got.LastKind != plain.LastKind || got.TailSHA256 != plain.TailSHA256 {
		t.Fatalf("zst 与明文不一致: plain=%+v zst=%+v", plain, got)
	}
}
