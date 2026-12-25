package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 验收1: 含 .bridge-preserve 的工作区抓快照，快照内容不含递归项。
func TestStorageSnapshotExcludesBridgePreserve(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "lane-preserve")
	initSnapshotRepo(t, dir)
	writeTestFile(t, filepath.Join(dir, ".bridge-preserve", "tr-old", "work.patch"), "PRESERVE_RECURSIVE_MARKER\n")
	writeTestFile(t, filepath.Join(dir, ".bridge-preserve", "tr-old", "untracked-files", "x.txt"), "PRESERVE_RECURSIVE_MARKER\n")
	writeTestFile(t, filepath.Join(dir, "sub", ".bridge-preserve", "y.txt"), "PRESERVE_RECURSIVE_MARKER\n")
	writeTestFile(t, filepath.Join(dir, "keep.txt"), "keep me\n")
	home := t.TempDir()
	t.Setenv("HOME", home)
	ex := b64SnapshotExec{inner: &localSnapshotExec{}}
	snap, err := captureRemoteGitSnapshot(context.Background(), ex, "tr-p", "sid-p", []string{dir}, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range snap.Untracked {
		if strings.Contains(p, ".bridge-preserve") {
			t.Fatalf("untracked 含 preserve 递归项: %v", snap.Untracked)
		}
	}
	for _, f := range snap.UntrackedContents {
		if strings.Contains(f.Path, ".bridge-preserve") || strings.Contains(f.Content, "PRESERVE_RECURSIVE_MARKER") {
			t.Fatalf("untracked_contents 含 preserve 递归内容: %+v", f)
		}
	}
	if strings.Contains(snap.Diff, "PRESERVE_RECURSIVE_MARKER") {
		t.Fatalf("diff 含 preserve 内容")
	}
	found := false
	for _, f := range snap.UntrackedContents {
		if f.Path == "keep.txt" {
			found = true
		}
	}
	if !found {
		t.Fatalf("正常未跟踪文件被误排: %+v", snap.UntrackedContents)
	}
	if got := classifySnapshotPath(".bridge-preserve/tr/work.patch", 10); got == "" {
		t.Fatalf("classify 未排除 .bridge-preserve")
	}
}

// 验收2: v3 连续两周期不变，第二周期零新文件、零重写(mtime 不变)。
func TestStorageV3UnchangedZeroWrite(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD", "on")
	snap := &gitSnapshot{Head: "abc", Branch: "b", Dirty: true, Diff: strings.Repeat("+x\n", 500), At: 1700000000}
	writeGitSnapshot("tr-z", "sid-z", snap)
	root := filepath.Join(home, ".local", "state", "bridge", "session-git")
	type fi struct {
		size  int64
		mtime int64
	}
	snapshot := func() map[string]fi {
		m := map[string]fi{}
		_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				info, _ := d.Info()
				m[p] = fi{info.Size(), info.ModTime().UnixNano()}
			}
			return nil
		})
		return m
	}
	before := snapshot()
	if len(before) == 0 {
		t.Fatal("首周期未落盘")
	}
	time.Sleep(20 * time.Millisecond)
	snap.At += 90 // 周期推进，内容不变
	stats := writeGitSnapshot("tr-z", "sid-z", snap)
	after := snapshot()
	if len(after) != len(before) {
		t.Fatalf("第二周期文件数 %d -> %d，应零新文件", len(before), len(after))
	}
	for p, b := range before {
		if after[p] != b {
			t.Fatalf("第二周期重写了 %s: %+v -> %+v", p, b, after[p])
		}
	}
	if stats.ProjectedWriteBytes != 0 {
		t.Fatalf("零写入周期 ProjectedWriteBytes=%d want 0", stats.ProjectedWriteBytes)
	}
	loaded, _ := latestControlPlaneSnapshot("tr-z", "sid-z")
	if loaded == nil || loaded.Diff != snap.Diff {
		t.Fatalf("读回失败 %+v", loaded)
	}
}

// 全局 CAS: 两 session 同内容只存一份对象，读端双兼容。
func TestStorageGlobalCASDedupAcrossSessions(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("BRIDGE_SESSION_GIT_SNAPSHOT_DEDUP_ZSTD", "on")
	mk := func() *gitSnapshot {
		return &gitSnapshot{Head: "abc", Branch: "b", Dirty: true, Diff: strings.Repeat("+same\n", 500), At: 1700000000}
	}
	writeGitSnapshot("tr-a", "sid-a", mk())
	writeGitSnapshot("tr-b", "sid-b", mk())
	root := filepath.Join(home, ".local", "state", "bridge", "session-git")
	var objects []string
	_ = filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() && strings.HasSuffix(p, ".json.zst") {
			objects = append(objects, p)
		}
		return nil
	})
	if len(objects) != 1 {
		t.Fatalf("跨 session 同内容对象数=%d want 1: %v", len(objects), objects)
	}
	for _, tc := range [][2]string{{"tr-a", "sid-a"}, {"tr-b", "sid-b"}} {
		loaded, _ := latestControlPlaneSnapshot(tc[0], tc[1])
		if loaded == nil || loaded.Head != "abc" {
			t.Fatalf("%s 读回失败 %+v", tc[1], loaded)
		}
		if loaded.SID != tc[1] {
			t.Fatalf("%s 读回 SID=%q，引用身份未恢复", tc[1], loaded.SID)
		}
	}
}

// flag canary 自检: 代码内可执行检查，默认 off 不变。
func TestStorageSnapshotCanarySelfCheck(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	rep := snapshotDedupZstdCanaryCheck()
	if !rep.OK {
		t.Fatalf("canary 自检未过: %+v", rep)
	}
	if rep.DefaultMode != snapshotStoreOff {
		t.Fatalf("默认模式被改: %v", rep.DefaultMode)
	}
	for _, name := range []string{"reader_roundtrip", "object_reclaim", "restore_decode", "zero_write_unchanged", "preserve_excluded"} {
		found := false
		for _, c := range rep.Checks {
			if c.Name == name && c.OK {
				found = true
			}
		}
		if !found {
			t.Fatalf("canary 缺检查 %s: %+v", name, rep.Checks)
		}
	}
}
