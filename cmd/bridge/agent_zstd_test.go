package main

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/transcriptz"
)

// .jsonl.zst 活跃压缩与明文同口径判活；turn_end 尾不判活。
func TestLiveFromTranscriptsZstd(t *testing.T) {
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
	writeZst("live-zst.jsonl.zst", "{\"k\":\"update\"}\n")
	writeZst("done-zst.jsonl.zst", "{\"k\":\"turn_end\"}\n")
	live, err := liveFromTranscripts(dir, now, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if len(live) != 1 || live[0].ID != "live-zst" {
		t.Fatalf("只应判活 live-zst，got %+v", live)
	}
}
