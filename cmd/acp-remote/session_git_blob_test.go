package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// blob 接线验收（session-git capture 抽 blob + 读端 Expand 双兼容）：
// 大字段（≥8KiB，沿 blobcas.ExtractThreshold）capture 写入时抽进全局
// CAS 只存 $blob 引用；restore/读端逐字节还原；旧内联快照双兼容读；
// flag 默认 off 行为不变，shadow 只观测不写 CAS。

func blobTestSessionGitDir(home string) string {
	return filepath.Join(home, ".local", "state", "bridge", "session-git")
}

func blobTestBigContent() string {
	// 64KiB 工具结果形大字段，带可辨识标记。
	return "TOOL-RESULT-MARKER\n" + strings.Repeat("0123456789abcdef payload line\n", 2048)
}

func blobTestSnap(big string) *gitSnapshot {
	return &gitSnapshot{
		Head: "abc123", Branch: "main", Dirty: true, At: 1700000000,
		Diff: big,
		Repos: []snapshotRepo{{
			Path: "/work/repo", Head: "abc123", Diff: big,
			UntrackedContents: []snapshotFile{{Path: "big.txt", Content: big, Size: int64(len(big))}},
		}},
		UntrackedContents: []snapshotFile{{Path: "big.txt", Content: big, Size: int64(len(big))}},
	}
}

func blobTestStoreStats(t *testing.T, root string) (files int, manifests int, total int64) {
	t.Helper()
	err := filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		files++
		total += info.Size()
		if strings.Contains(p, string(filepath.Separator)+"blobs"+string(filepath.Separator)) && strings.HasSuffix(p, ".json") {
			manifests++
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return files, manifests, total
}

// 验收1: blob=on capture 后大字段物理一份 + 快照只存 $blob 引用，
// 第二个 session 同内容零新增；读端/restore 逐字节一致。
func TestBlobWiringCaptureExtractsOneCopyRestoreByteIdentical(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD", "on")
	t.Setenv(snapshotBlobEnv, "on")
	big := blobTestBigContent()
	stats := writeGitSnapshot("tr-b1", "sid-b1", blobTestSnap(big))
	if stats.Fallback != "" {
		t.Fatalf("write fallback: %s", stats.Fallback)
	}
	if stats.BlobMode != snapshotBlobOn || stats.BlobRefs < 1 || stats.BlobBytes < int64(len(big)) {
		t.Fatalf("stats blob 账不对: %+v", stats)
	}
	dir := blobTestSessionGitDir(home)
	// 快照对象（v3 CAS）里只有引用，没有大字段原文。
	raw, err := os.ReadFile(filepath.Join(dir, "tr-b1.json"))
	if err != nil {
		t.Fatal(err)
	}
	ref, ok := parseSnapshotRef(raw)
	if !ok {
		t.Fatalf("latest 不是 v3 引用: %s", raw)
	}
	objRaw, err := os.ReadFile(snapshotGlobalObjectPath(dir, ref.Ref))
	if err != nil {
		t.Fatal(err)
	}
	plain, err := zstdDecode(objRaw)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(plain), `"$blob":"sha256:`) {
		t.Fatalf("对象 payload 无 $blob 引用: %.200s", plain)
	}
	if strings.Contains(string(plain), "TOOL-RESULT-MARKER") {
		t.Fatalf("对象 payload 仍内联大字段原文")
	}
	// 同一内容在 Diff/Repos.Diff/UntrackedContents 三处出现，物理只一份。
	storeRoot := filepath.Join(dir, "blob-cas")
	files1, manifests1, total1 := blobTestStoreStats(t, storeRoot)
	if manifests1 != 1 {
		t.Fatalf("blob manifest 应为 1 份，实 %d（files=%d）", manifests1, files1)
	}
	// 第二个 session 同内容 capture：CAS 零增长。
	stats2 := writeGitSnapshot("tr-b2", "sid-b2", blobTestSnap(big))
	if stats2.Fallback != "" {
		t.Fatalf("second write fallback: %s", stats2.Fallback)
	}
	files2, manifests2, total2 := blobTestStoreStats(t, storeRoot)
	if files2 != files1 || manifests2 != 1 || total2 != total1 {
		t.Fatalf("第二 session CAS 应零增长: (%d,%d,%d)->(%d,%d,%d)", files1, manifests1, total1, files2, manifests2, total2)
	}
	// 读端 Expand 还原逐字节一致（restore 消费的就是这份 gitSnapshot）。
	back, _ := latestControlPlaneSnapshot("tr-b1", "sid-b1")
	if back == nil {
		t.Fatal("读端返回 nil")
	}
	if back.Diff != big || len(back.Repos) != 1 || back.Repos[0].Diff != big ||
		len(back.UntrackedContents) != 1 || back.UntrackedContents[0].Content != big ||
		len(back.Repos[0].UntrackedContents) != 1 || back.Repos[0].UntrackedContents[0].Content != big {
		t.Fatalf("restore 还原不逐字节一致: diff=%d repos=%d", len(back.Diff), len(back.Repos))
	}
	// flag 关掉后仍能读已抽 blob 的快照（回滚不丢读）。
	t.Setenv(snapshotBlobEnv, "off")
	back2, _ := latestControlPlaneSnapshot("tr-b1", "sid-b1")
	if back2 == nil || back2.Diff != big {
		t.Fatalf("flag off 读 blob 快照失败: %+v", back2)
	}
}

// 验收2: 旧内联快照双兼容读（legacy 明文 JSON + v3 无 blob 对象）。
func TestBlobWiringOldInlineSnapshotsReadable(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv(snapshotBlobEnv, "on")
	big := blobTestBigContent()
	dir := blobTestSessionGitDir(home)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	// legacy 内联：大字段原文直接在 latest JSON 里。
	legacy := blobTestSnap(big)
	legacy.Trace, legacy.SID = "tr-old", "sid-old"
	data, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tr-old.json"), append(data, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	back, _ := latestControlPlaneSnapshot("tr-old", "sid-old")
	if back == nil || back.Diff != big || back.UntrackedContents[0].Content != big {
		t.Fatalf("旧内联快照读失败: %+v", back)
	}
	// v3 对象无 blob（dedup on、blob off 写出）→ blob on 读端仍可读。
	t.Setenv("BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD", "on")
	t.Setenv(snapshotBlobEnv, "off")
	writeGitSnapshot("tr-v3", "sid-v3", blobTestSnap(big))
	t.Setenv(snapshotBlobEnv, "on")
	back2, _ := latestControlPlaneSnapshot("tr-v3", "sid-v3")
	if back2 == nil || back2.Diff != big {
		t.Fatalf("v3 无 blob 对象读失败: %+v", back2)
	}
}

// 验收3: flag 默认 off（及未知值）行为不变——内联落盘、不建 CAS。
func TestBlobWiringFlagOffBehaviorUnchanged(t *testing.T) {
	if got := snapshotBlobModeFromEnv(func(string) string { return "" }); got != snapshotBlobOff {
		t.Fatalf("默认应 off，实 %v", got)
	}
	if got := snapshotBlobModeFromEnv(func(string) string { return "bogus" }); got != snapshotBlobOff {
		t.Fatalf("未知值应回 off，实 %v", got)
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	big := blobTestBigContent()
	stats := writeGitSnapshot("tr-off", "sid-off", blobTestSnap(big))
	if stats.BlobMode != snapshotBlobOff || stats.BlobRefs != 0 {
		t.Fatalf("off 时 stats 不应有 blob 账: %+v", stats)
	}
	dir := blobTestSessionGitDir(home)
	raw, err := os.ReadFile(filepath.Join(dir, "tr-off.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "TOOL-RESULT-MARKER") || strings.Contains(string(raw), "$blob") {
		t.Fatalf("off 时应内联原文且无 $blob 引用")
	}
	if _, err := os.Stat(filepath.Join(dir, "blob-cas")); !os.IsNotExist(err) {
		t.Fatalf("off 时不应建 blob-cas 目录，stat err=%v", err)
	}
	back, _ := latestControlPlaneSnapshot("tr-off", "sid-off")
	if back == nil || back.Diff != big {
		t.Fatalf("off 读回不一致")
	}
}

// 验收4: shadow 只观测——内联落盘不变、不写 CAS、账面给出可抽引用数。
func TestBlobWiringShadowObservesOnly(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv(snapshotBlobEnv, "shadow")
	big := blobTestBigContent()
	stats := writeGitSnapshot("tr-sh", "sid-sh", blobTestSnap(big))
	if stats.BlobMode != snapshotBlobShadow || stats.BlobRefs < 1 || stats.BlobBytes < int64(len(big)) {
		t.Fatalf("shadow 账不对: %+v", stats)
	}
	if !strings.Contains(stats.ShadowLine, "SESSION-GIT-BLOB-SHADOW") {
		t.Fatalf("shadow 行缺失: %q", stats.ShadowLine)
	}
	dir := blobTestSessionGitDir(home)
	raw, err := os.ReadFile(filepath.Join(dir, "tr-sh.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "TOOL-RESULT-MARKER") {
		t.Fatalf("shadow 不应改变内联落盘")
	}
	if _, err := os.Stat(filepath.Join(dir, "blob-cas")); !os.IsNotExist(err) {
		t.Fatalf("shadow 不应写 CAS，stat err=%v", err)
	}
}

// 验收5: 启用前 canary 自检全绿且默认 off。
func TestBlobWiringCanarySelfCheck(t *testing.T) {
	rep := snapshotBlobCanaryCheck()
	if rep.DefaultMode != snapshotBlobOff {
		t.Fatalf("canary 默认 mode 应 off，实 %v", rep.DefaultMode)
	}
	if !rep.OK {
		t.Fatalf("canary 未全绿: %+v", rep.Checks)
	}
}
