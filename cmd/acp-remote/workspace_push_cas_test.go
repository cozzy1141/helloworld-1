package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/archive"
	"github.com/stickland1101/bridge/internal/client"
)

// CAS 增量接线 fail-first（流量落地 D）：
//   - shadow：计量 would-be 增量字节进 sidecar，绝不传输；
//   - BRIDGE_WORKSPACE_PUSH_CAS=on：只传变更文件子集；
//   - 同仓第二 session（远端 manifest 已一致）：want=0 不传；
//   - have 缺失/未知：回落全量，绝不拿未知 have 做增量；
//   - 非法 CAS 值点名报错。

type casFakeClient struct {
	fakeWorkspaceClient
	subsetCalls [][]string
	subsetBytes int64
}

func (f *casFakeClient) PushFilesStream(_ context.Context, _ string, _ string, paths []string, _ int64) (int64, error) {
	f.subsetCalls = append(f.subsetCalls, append([]string(nil), paths...))
	if f.subsetBytes == 0 {
		return 42, nil
	}
	return f.subsetBytes, nil
}

func casRunner(t *testing.T, local, remote string, fc *casFakeClient) *acpRunner {
	t.Helper()
	r, _ := workspaceModeRunner(t, local, remote)
	_ = fc
	return r
}

func seedRemoteManifest(t *testing.T, fc *casFakeClient, remote, local string) {
	t.Helper()
	m, err := buildLocalWorkspaceManifest(local)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if fc.files == nil {
		fc.files = map[string][]byte{}
	}
	fc.files[remote+"/"+archive.WorkspaceManifestFile] = raw
}

func readSidecar(t *testing.T, dir string) map[string]any {
	t.Helper()
	got := manifestSidecars(t, dir)
	if len(got) != 1 {
		t.Fatalf("应有 1 个 sidecar，实际 %d", len(got))
	}
	raw, err := os.ReadFile(filepath.Join(dir, got[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	var rec map[string]any
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatal(err)
	}
	return rec
}

func TestCASShadowMetersWouldBeIncrementalBytes(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "shadow")
	local := writeWorkspace(t, map[string]string{
		"a.txt": strings.Repeat("a", 1000),
		"b.txt": strings.Repeat("b", 1000),
	})
	fc := &casFakeClient{fakeWorkspaceClient: fakeWorkspaceClient{
		stat: client.StatResp{Exists: true, IsDir: true}, files: map[string][]byte{}, execOut: "a.txt\n",
	}}
	seedRemoteManifest(t, fc, "/work/cas-shadow", local)
	// 本地改一个文件：would-be 只应含 b 的新内容。
	if err := os.WriteFile(filepath.Join(local, "b.txt"), []byte(strings.Repeat("B", 500)), 0o644); err != nil {
		t.Fatal(err)
	}
	r := casRunner(t, local, "/work/cas-shadow", fc)
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/cas-shadow", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 0 || len(fc.subsetCalls) != 0 {
		t.Fatalf("shadow 不得传输 pushed=%d subset=%d", fc.pushed, len(fc.subsetCalls))
	}
	rec := readSidecar(t, manifestDir)
	if rec["cas_have_state"] != "present" {
		t.Fatalf("cas_have_state 应 present，实际 %v（rec=%v）", rec["cas_have_state"], rec)
	}
	if rec["cas_want_files"] != float64(1) || rec["cas_want_blob_bytes"] != float64(500) {
		t.Fatalf("would-be 应只含变更文件 500B，实际 want_files=%v blob_bytes=%v",
			rec["cas_want_files"], rec["cas_want_blob_bytes"])
	}
	wouldBe, ok := rec["cas_would_be_tar_bytes"].(float64)
	if !ok || wouldBe <= 0 || wouldBe >= 1500 {
		t.Fatalf("would-be tar 字节应为子集压缩后小字节，实际 %v", rec["cas_would_be_tar_bytes"])
	}
	if rec["cas_unchanged_files"] != float64(1) {
		t.Fatalf("unchanged 应为 1，实际 %v", rec["cas_unchanged_files"])
	}
}

func TestCASOnTransfersOnlyChangedSubset(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_CAS", "on")
	local := writeWorkspace(t, map[string]string{"a.txt": "aaa", "b.txt": "bbb", "sub/c.txt": "ccc"})
	fc := &casFakeClient{fakeWorkspaceClient: fakeWorkspaceClient{
		stat: client.StatResp{Exists: true, IsDir: true}, files: map[string][]byte{}, execOut: "a.txt\n",
	}}
	seedRemoteManifest(t, fc, "/work/cas-on", local)
	if err := os.WriteFile(filepath.Join(local, "b.txt"), []byte("BBB-changed"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := casRunner(t, local, "/work/cas-on", fc)
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/cas-on", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 0 {
		t.Fatalf("CAS on 不得全量 PushDirStream，实际 %d", fc.pushed)
	}
	if len(fc.subsetCalls) != 1 || len(fc.subsetCalls[0]) != 1 || fc.subsetCalls[0][0] != "b.txt" {
		t.Fatalf("子集应只含 b.txt，实际 %v", fc.subsetCalls)
	}
	rec := readSidecar(t, manifestDir)
	if rec["cas_transfer"] != "subset" || rec["phase"] != "done" {
		t.Fatalf("sidecar 应记 subset/done，实际 transfer=%v phase=%v", rec["cas_transfer"], rec["phase"])
	}
	// 推送后远端 manifest 已更新为新清单（caller publish）。
	if _, ok := fc.files["/work/cas-on/"+archive.WorkspaceManifestFile]; !ok {
		t.Fatal("远端 manifest 应已 publish")
	}
}

func TestCASSecondSessionSameRepoWantZero(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_CAS", "on")
	local := writeWorkspace(t, map[string]string{"a.txt": "aaa", "b.txt": "bbb"})
	fc := &casFakeClient{fakeWorkspaceClient: fakeWorkspaceClient{
		stat: client.StatResp{Exists: true, IsDir: true}, files: map[string][]byte{}, execOut: "a.txt\n",
	}}
	// 第一 session 已推完：远端 manifest 与本地一致。
	seedRemoteManifest(t, fc, "/work/cas-same", local)
	r := casRunner(t, local, "/work/cas-same", fc)
	r.dispatchExternalID = "session-second"
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/cas-same", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 0 || len(fc.subsetCalls) != 0 {
		t.Fatalf("同仓第二 session want=0 不得传输 pushed=%d subset=%d", fc.pushed, len(fc.subsetCalls))
	}
	rec := readSidecar(t, manifestDir)
	if rec["cas_want_files"] != float64(0) || rec["cas_transfer"] != "skip-unchanged" {
		t.Fatalf("应记 want=0 skip-unchanged，实际 want=%v transfer=%v", rec["cas_want_files"], rec["cas_transfer"])
	}
}

func TestCASOnMissingHaveFallsBackFull(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_CAS", "on")
	local := writeWorkspace(t, map[string]string{"a.txt": "aaa"})
	fc := &casFakeClient{fakeWorkspaceClient: fakeWorkspaceClient{
		stat: client.StatResp{Exists: true, IsDir: true}, files: map[string][]byte{}, execOut: "a.txt\n",
	}}
	r := casRunner(t, local, "/work/cas-missing", fc)
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/cas-missing", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 1 || len(fc.subsetCalls) != 0 {
		t.Fatalf("have 缺失应回落全量 pushed=%d subset=%d", fc.pushed, len(fc.subsetCalls))
	}
	rec := readSidecar(t, manifestDir)
	if rec["cas_have_state"] != "missing" || rec["cas_transfer"] != "fallback-full" {
		t.Fatalf("应记 missing/fallback-full，实际 %v/%v", rec["cas_have_state"], rec["cas_transfer"])
	}
}

func TestCASInvalidValueNamed(t *testing.T) {
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", t.TempDir())
	t.Setenv("BRIDGE_WORKSPACE_PUSH_CAS", "onn")
	local := writeWorkspace(t, map[string]string{"a.txt": "aaa"})
	fc := &casFakeClient{fakeWorkspaceClient: fakeWorkspaceClient{
		stat: client.StatResp{Exists: true, IsDir: true}, files: map[string][]byte{}, execOut: "a.txt\n",
	}}
	r := casRunner(t, local, "/work/cas-invalid", fc)
	err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/cas-invalid", nil, false)
	if err == nil || !strings.Contains(err.Error(), "BRIDGE_WORKSPACE_PUSH_CAS") || !strings.Contains(err.Error(), "onn") {
		t.Fatalf("非法 CAS 值必须点名变量和值，实际 %v", err)
	}
	if fc.pushed != 0 || len(fc.subsetCalls) != 0 {
		t.Fatal("非法 CAS 值不得传输")
	}
}

func TestCASOffDisablesMetering(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "shadow")
	t.Setenv("BRIDGE_WORKSPACE_PUSH_CAS", "off")
	local := writeWorkspace(t, map[string]string{"a.txt": "aaa"})
	fc := &casFakeClient{fakeWorkspaceClient: fakeWorkspaceClient{
		stat: client.StatResp{Exists: true, IsDir: true}, files: map[string][]byte{}, execOut: "a.txt\n",
	}}
	r := casRunner(t, local, "/work/cas-off", fc)
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/cas-off", nil, false); err != nil {
		t.Fatal(err)
	}
	rec := readSidecar(t, manifestDir)
	if _, ok := rec["cas_want_files"]; ok {
		t.Fatalf("CAS off 不应计量，rec=%v", rec)
	}
}

func TestCASOnCorruptHaveFallsBackFull(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_CAS", "on")
	local := writeWorkspace(t, map[string]string{"a.txt": "aaa"})
	fc := &casFakeClient{fakeWorkspaceClient: fakeWorkspaceClient{
		stat: client.StatResp{Exists: true, IsDir: true}, execOut: "a.txt\n",
		files: map[string][]byte{"/work/cas-corrupt/" + archive.WorkspaceManifestFile: []byte("{not-json")},
	}}
	r := casRunner(t, local, "/work/cas-corrupt", fc)
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/cas-corrupt", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 1 || len(fc.subsetCalls) != 0 {
		t.Fatalf("have 损坏（unknown）应回落全量 pushed=%d subset=%d", fc.pushed, len(fc.subsetCalls))
	}
	rec := readSidecar(t, manifestDir)
	if rec["cas_have_state"] != "unknown" || rec["cas_transfer"] != "fallback-full" {
		t.Fatalf("应记 unknown/fallback-full，实际 %v/%v", rec["cas_have_state"], rec["cas_transfer"])
	}
	if _, ok := rec["cas_error"]; !ok {
		t.Fatalf("unknown 必须留 cas_error，rec=%v", rec)
	}
}

func TestCASDeleteOnlyPublishesManifest(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_CAS", "on")
	local := writeWorkspace(t, map[string]string{"a.txt": "aaa", "gone.txt": "ggg"})
	fc := &casFakeClient{fakeWorkspaceClient: fakeWorkspaceClient{
		stat: client.StatResp{Exists: true, IsDir: true}, files: map[string][]byte{}, execOut: "a.txt\n",
	}}
	seedRemoteManifest(t, fc, "/work/cas-delete", local)
	if err := os.Remove(filepath.Join(local, "gone.txt")); err != nil {
		t.Fatal(err)
	}
	r := casRunner(t, local, "/work/cas-delete", fc)
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/cas-delete", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 0 || len(fc.subsetCalls) != 0 {
		t.Fatalf("delete-only want=0 不得传输 pushed=%d subset=%d", fc.pushed, len(fc.subsetCalls))
	}
	rec := readSidecar(t, manifestDir)
	if rec["cas_delete_files"] != float64(1) || rec["cas_transfer"] != "skip-unchanged" {
		t.Fatalf("应记 delete=1 skip-unchanged，实际 %v/%v", rec["cas_delete_files"], rec["cas_transfer"])
	}
	// 远端 manifest 已 publish 为不含 gone.txt 的新清单。
	remote, err := archive.ParseWorkspaceManifest(fc.files["/work/cas-delete/"+archive.WorkspaceManifestFile])
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range remote.Manifest {
		if e.LogicalPath == "gone.txt" {
			t.Fatal("publish 后远端清单不应再含 gone.txt")
		}
	}
}
