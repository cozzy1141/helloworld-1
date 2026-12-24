package dash

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/keepersnap"
)

func TestKeeperSnapshotEndpoint(t *testing.T) {
	col, _, _ := newTestCollector(t)
	root := t.TempDir()
	mem := filepath.Join(root, "meminfo")
	if err := os.WriteFile(mem, []byte("MemAvailable: 524288 kB\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	tr := filepath.Join(root, "transcripts")
	if err := os.MkdirAll(filepath.Join(tr, "pi-remote"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tr, "pi-remote", "a.jsonl"), make([]byte, 12), 0o600); err != nil {
		t.Fatal(err)
	}
	inbox := filepath.Join(root, "lane-inbox")
	if err := os.MkdirAll(filepath.Join(inbox, "lane-x"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inbox, "lane-x", "9-done-20261216T010203Z.json"), []byte(`{}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// A newer seq in another lane must not hide the disk critical alert, and
	// the alert consumer must see it with a real freshness (not 0/unknown).
	if err := os.MkdirAll(filepath.Join(inbox, "disk-watermark-alerts"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(inbox, "disk-watermark-alerts", "1-blocked-20261216T010204Z.json"),
		[]byte(`{"seq":1,"kind":"blocked","marker":"DISK-WATERMARK-CRITICAL-ALERT","free_gib":2.5}`), 0o600); err != nil {
		t.Fatal(err)
	}
	col.cfg.KeeperSnapshot = &keepersnap.Config{
		DiskPath:        root,
		MeminfoPath:     mem,
		StateDir:        filepath.Join(root, "state"),
		TranscriptsPath: tr,
		InboxPath:       inbox,
		Now:             func() time.Time { return time.Date(2026, 12, 16, 1, 3, 0, 0, time.UTC) },
	}
	h := col.Handler("admin:apw")

	// 与 /api/state 同级鉴权：未认证必须 401。
	if w := doReq(h, "GET", "/api/keeper/snapshot", "", "", ""); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status=%d, want 401", w.Code)
	}
	// 只读视图对普通登录用户开放。
	w := doReq(h, "GET", "/api/keeper/snapshot", "view", "vpw", "")
	if w.Code != http.StatusOK {
		t.Fatalf("viewer status=%d body=%s", w.Code, w.Body.String())
	}
	var snap keepersnap.Snapshot
	if err := json.Unmarshal(w.Body.Bytes(), &snap); err != nil {
		t.Fatalf("decode: %v body=%s", err, w.Body.String())
	}
	if snap.MemAvailableMB != 512 || snap.Inbox.MaxSeq != 9 || snap.Transcripts.Bytes != 12 {
		t.Fatalf("snapshot fields: %+v", snap)
	}
	if snap.DiskAlert.State != "critical" || snap.DiskAlert.Freshness != "fresh" ||
		snap.DiskAlert.AgeS == nil || *snap.DiskAlert.AgeS != 56 || snap.DiskAlert.FreeGiB == nil {
		t.Fatalf("disk alert consumer view: %+v", snap.DiskAlert)
	}
	if snap.Rev == "" || snap.Locks == nil {
		t.Fatalf("missing rev/locks: %+v", snap)
	}
	// 鉴权内回读：session_transcripts 必须在 snapshot payload 显形
	// （status/来源/观测时间），不再只能靠 /api/state 猜。
	var raw map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &raw); err != nil {
		t.Fatal(err)
	}
	st, ok := raw["session_transcripts"].(map[string]any)
	if !ok || st["status"] != "ok" || st["source"] == nil || st["source"] == "" ||
		st["files"] != float64(1) || st["bytes"] != float64(12) ||
		st["observed_at"] != float64(time.Date(2026, 12, 16, 1, 3, 0, 0, time.UTC).Unix()) {
		t.Fatalf("session_transcripts readback: %v body=%s", st, w.Body.String())
	}
	// 转录目录缺失时鉴权回读仍 200，但 status=no_data 且计数省略（缺失≠0）。
	col.cfg.KeeperSnapshot.TranscriptsPath = filepath.Join(root, "no-transcripts")
	wm := doReq(h, "GET", "/api/keeper/snapshot", "view", "vpw", "")
	if wm.Code != http.StatusOK {
		t.Fatalf("missing-transcripts status=%d body=%s", wm.Code, wm.Body.String())
	}
	var rawM map[string]any
	if err := json.Unmarshal(wm.Body.Bytes(), &rawM); err != nil {
		t.Fatal(err)
	}
	stm, ok := rawM["session_transcripts"].(map[string]any)
	if !ok || stm["status"] != "no_data" {
		t.Fatalf("missing session_transcripts: %v body=%s", stm, wm.Body.String())
	}
	if _, has := stm["files"]; has {
		t.Fatalf("no_data must omit files (missing != 0): %v", stm)
	}
	col.cfg.KeeperSnapshot.TranscriptsPath = tr
	// 兼容别名 /api/snapshot。
	if w2 := doReq(h, "GET", "/api/snapshot", "admin", "apw", ""); w2.Code != http.StatusOK {
		t.Fatalf("alias status=%d", w2.Code)
	}
	// 只读：POST 必须 405，不进入写路径。
	if wp := doReq(h, "POST", "/api/keeper/snapshot", "admin", "apw", `{}`); wp.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST status=%d, want 405", wp.Code)
	}
}
