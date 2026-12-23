package main

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
)

// 本文件是 bridge-push 仪器化/三模式开关的 fail-first 夹具：
// 现网形态（无 manifest、无 BRIDGE_WORKSPACE_PUSH_MODE 语义）下这些断言先红。
// 红线口径：
//   - on（默认）：照旧推送，但每次 push 前后必须落 manifest sidecar；
//   - shadow：只落 manifest，不造 tar、不传；
//   - off：不落 manifest、不传，只记一行事件；
//   - 非法值：点名变量和值报错，绝不静默回落到 on。

func workspaceModeRunner(t *testing.T, local, remote string) (*acpRunner, *fakeWorkspaceClient) {
	t.Helper()
	fc := &fakeWorkspaceClient{
		stat:    client.StatResp{Exists: true, IsDir: true, Entries: 2},
		files:   map[string][]byte{},
		execOut: "a.txt\n",
	}
	r := &acpRunner{
		f:                  &acpFlags{syncMode: "push", syncMaxMB: 64},
		cfg:                &acpConfig{localCwd: local, remoteCwd: remote, trace: "t-push-manifest", lane: "lane-raw-name"},
		dispatchExternalID: "session-raw-id",
		logf:               t.Logf,
	}
	return r, fc
}

func manifestSidecars(t *testing.T, dir string) []os.DirEntry {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []os.DirEntry
	for _, e := range entries {
		if !e.IsDir() && strings.HasPrefix(e.Name(), "workspace-push-") && strings.HasSuffix(e.Name(), ".json") {
			out = append(out, e)
		}
	}
	return out
}

func TestWorkspacePushManifestOnWritesSidecar(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	local := writeWorkspace(t, map[string]string{"a.txt": "hello", "sub/b.txt": "world"})
	r, fc := workspaceModeRunner(t, local, "/work/sidecar")
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/sidecar", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 1 {
		t.Fatalf("on 模式应照旧推送一次，实际 %d", fc.pushed)
	}
	got := manifestSidecars(t, manifestDir)
	if len(got) != 1 {
		t.Fatalf("on 模式每次 push 必须落 1 个 manifest sidecar，实际 %d", len(got))
	}
	raw, err := os.ReadFile(manifestDir + "/" + got[0].Name())
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"trigger"`, `"source_path"`, `"st_dev"`, `"entry_count"`, `"total_bytes"`, `"entry_list_sha256"`, `"top_entries"`, `"tar_bytes"`, `"started_at"`, `"ended_at"`, `"lane"`, `"session"`} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("manifest 缺字段 %s：%s", want, raw)
		}
	}
	if strings.Contains(string(raw), "lane-raw-name") || strings.Contains(string(raw), "session-raw-id") {
		t.Fatalf("lane/session 必须脱敏：%s", raw)
	}
	if !strings.Contains(string(raw), `"lane": "sha256:`) || !strings.Contains(string(raw), `"session": "sha256:`) {
		t.Fatalf("lane/session 应为 sha256 前缀：%s", raw)
	}
}

func TestWorkspacePushManifestShadowSkipsTarAndTransfer(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "shadow")
	local := writeWorkspace(t, map[string]string{"a.txt": "hello", "sub/b.txt": "world"})
	r, fc := workspaceModeRunner(t, local, "/work/shadow")
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/shadow", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 0 {
		t.Fatalf("shadow 不得造 tar/传输，PushDirStream 调用 %d", fc.pushed)
	}
	if got := manifestSidecars(t, manifestDir); len(got) != 1 {
		t.Fatalf("shadow 必须落 1 个 manifest，实际 %d", len(got))
	}
}

func TestWorkspacePushManifestOffSkipsSidecarAndTransfer(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "off")
	local := writeWorkspace(t, map[string]string{"a.txt": "hello"})
	r, fc := workspaceModeRunner(t, local, "/work/off")
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/off", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 0 {
		t.Fatalf("off 不得推送，PushDirStream 调用 %d", fc.pushed)
	}
	if got := manifestSidecars(t, manifestDir); len(got) != 0 {
		t.Fatalf("off 不得落 manifest，实际 %d", len(got))
	}
}

func TestWorkspacePushManifestRejectsInvalidMode(t *testing.T) {
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "shdaow")
	local := writeWorkspace(t, map[string]string{"a.txt": "hello"})
	r, fc := workspaceModeRunner(t, local, "/work/invalid")
	err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/invalid", nil, false)
	if err == nil {
		t.Fatal("非法模式必须报错，不能静默回落到 on")
	}
	if !strings.Contains(err.Error(), "BRIDGE_WORKSPACE_PUSH_MODE") || !strings.Contains(err.Error(), "shdaow") {
		t.Fatalf("错误必须点名变量和非法值，得到 %v", err)
	}
	if fc.pushed != 0 {
		t.Fatalf("非法模式不得推送，实际 %d", fc.pushed)
	}
}

func TestWorkspacePushManifestNeverInsideSource(t *testing.T) {
	local := writeWorkspace(t, map[string]string{"a.txt": "hello"})
	// 显式把 sidecar 目录指到源目录内：必须拒绝，绝不写进源目录。
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", local)
	r, fc := workspaceModeRunner(t, local, "/work/self")
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/self", nil, false); err == nil {
		t.Fatal("manifest 目录落在源目录内必须报错")
	}
	if _, err := os.Stat(local + "/workspace-push-manifests"); !os.IsNotExist(err) {
		t.Fatalf("源目录内不得出现 manifest 目录: %v", err)
	}
}
