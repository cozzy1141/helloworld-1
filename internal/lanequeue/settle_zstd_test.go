package lanequeue

import (
	"path/filepath"
	"testing"

	"github.com/stickland1101/bridge/internal/transcriptz"
)

// InspectTranscriptTail 对 .jsonl.zst 与明文同判定。
func TestInspectTranscriptTailZstd(t *testing.T) {
	dir := t.TempDir()
	content := "{\"k\":\"update\",\"p\":{\"sessionUpdate\":\"agent_message_chunk\"}}\n" +
		"{\"k\":\"turn_end\",\"p\":{\"stopReason\":\"end_turn\"}}\n"
	zstPath := filepath.Join(dir, "s1.jsonl.zst")
	w, err := transcriptz.OpenAppendWriter(zstPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Append([]byte(content)); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	ev, err := InspectTranscriptTail(zstPath, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !ev.HasTurnEnd || ev.StopReason != "end_turn" {
		t.Fatalf("zst tail evidence = %+v", ev)
	}
}
