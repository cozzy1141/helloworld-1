package keepersnap

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// session_transcripts 显形契约：snapshot payload 必须恒带该 key，
// status ∈ ok/no_data/unknown，带来源与观测时间；缺失/未知时计数
// 字段省略（缺失≠0），空目录的真 0 则必须显式出现。
func sessionTranscriptsRaw(t *testing.T, snap Snapshot) map[string]any {
	t.Helper()
	b, err := Marshal(snap)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	st, ok := raw["session_transcripts"].(map[string]any)
	if !ok {
		t.Fatalf("snapshot payload missing session_transcripts object: %s", b)
	}
	return st
}

func stConfig(root, tr string, now int64) Config {
	return Config{
		DiskPath:        root,
		MeminfoPath:     filepath.Join(root, "no-meminfo"),
		StateDir:        filepath.Join(root, "state"),
		TranscriptsPath: tr,
		InboxPath:       filepath.Join(root, "inbox"),
		Now:             func() time.Time { return time.Unix(now, 0) },
	}
}

func TestSessionTranscriptsOK(t *testing.T) {
	root := t.TempDir()
	tr := filepath.Join(root, "acp-transcripts", "pi-remote")
	writeTestFile(t, filepath.Join(tr, "a.jsonl"), make([]byte, 100), 0o600)
	writeTestFile(t, filepath.Join(tr, "b.jsonl"), make([]byte, 250), 0o600)
	mt := time.Unix(1700000100, 0)
	mtA := time.Unix(1700000000, 0)
	if err := os.Chtimes(filepath.Join(tr, "a.jsonl"), mtA, mtA); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(tr, "b.jsonl"), mt, mt); err != nil {
		t.Fatal(err)
	}
	snap := Collect(stConfig(root, filepath.Join(root, "acp-transcripts"), 1700000500))
	st := sessionTranscriptsRaw(t, snap)
	if st["status"] != "ok" {
		t.Fatalf("status=%v want ok: %v", st["status"], st)
	}
	if st["source"] == nil || st["source"] == "" {
		t.Fatalf("source missing: %v", st)
	}
	if st["path"] != filepath.Join(root, "acp-transcripts") {
		t.Fatalf("path=%v", st["path"])
	}
	if st["observed_at"] != float64(1700000500) {
		t.Fatalf("observed_at=%v want 1700000500", st["observed_at"])
	}
	if st["files"] != float64(2) || st["bytes"] != float64(350) {
		t.Fatalf("files/bytes=%v/%v want 2/350", st["files"], st["bytes"])
	}
	if st["latest_mtime"] != float64(1700000100) {
		t.Fatalf("latest_mtime=%v want 1700000100", st["latest_mtime"])
	}
	// rev 只随内容变：仅观测时间不同不得漂移。
	b, _ := Marshal(snap)
	var back Snapshot
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}
	back.TS += 99
	if got := revOf(back); got != snap.Rev {
		t.Fatalf("rev drifted on observed_at only: %s vs %s", got, snap.Rev)
	}
}

func TestSessionTranscriptsEmptyDirIsRealZero(t *testing.T) {
	root := t.TempDir()
	tr := filepath.Join(root, "acp-transcripts")
	if err := os.MkdirAll(tr, 0o700); err != nil {
		t.Fatal(err)
	}
	st := sessionTranscriptsRaw(t, Collect(stConfig(root, tr, 1700000500)))
	if st["status"] != "ok" || st["files"] != float64(0) || st["bytes"] != float64(0) {
		t.Fatalf("empty dir must be ok with explicit 0: %v", st)
	}
	if _, ok := st["latest_mtime"]; ok {
		t.Fatalf("latest_mtime must be omitted when no files: %v", st)
	}
}

func TestSessionTranscriptsMissingIsNoDataNotZero(t *testing.T) {
	root := t.TempDir()
	tr := filepath.Join(root, "no-transcripts")
	st := sessionTranscriptsRaw(t, Collect(stConfig(root, tr, 1700000600)))
	if st["status"] != "no_data" {
		t.Fatalf("status=%v want no_data: %v", st["status"], st)
	}
	for _, k := range []string{"files", "bytes", "latest_mtime"} {
		if _, ok := st[k]; ok {
			t.Fatalf("%s must be omitted on no_data (missing != 0): %v", k, st)
		}
	}
	if st["source"] == nil || st["source"] == "" || st["path"] != tr ||
		st["observed_at"] != float64(1700000600) {
		t.Fatalf("source/path/observed_at must stay visible on no_data: %v", st)
	}
	if st["error"] == nil || st["error"] == "" {
		t.Fatalf("error/detail must explain no_data: %v", st)
	}
}

func TestSessionTranscriptsUnreadableIsUnknownNotZero(t *testing.T) {
	root := t.TempDir()
	loop := filepath.Join(root, "loop")
	if err := os.Symlink(loop, loop); err != nil {
		t.Fatal(err)
	}
	st := sessionTranscriptsRaw(t, Collect(stConfig(root, loop, 1700000700)))
	if st["status"] != "unknown" {
		t.Fatalf("status=%v want unknown: %v", st["status"], st)
	}
	for _, k := range []string{"files", "bytes", "latest_mtime"} {
		if _, ok := st[k]; ok {
			t.Fatalf("%s must be omitted on unknown (missing != 0): %v", k, st)
		}
	}
	if st["error"] == nil || st["error"] == "" || st["observed_at"] != float64(1700000700) {
		t.Fatalf("error/observed_at must stay visible on unknown: %v", st)
	}
}
