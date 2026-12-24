package main

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/archive"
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

// TestWorkspacePushManifestShadowMeasuresTarBytes 是 tar_bytes 恒 0 的
// fail-first 夹具（2026-12-24 现网 111 行 shadow manifest 全 0）：shadow
// 不传输，但 tar_bytes 必须填“若真推会产生的 tar.gz 字节数”，否则
// shadow→off/incremental 省了多少流量不可证。口径须与 on 的 done 行一致
// （同一 archive.TarGz、同一单文件上限），只是字节流进 discard 不落盘。
func TestWorkspacePushManifestShadowMeasuresTarBytes(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "shadow")
	// 高可压缩内容：tar.gz 字节应显著小于 total_bytes，以此证明填的是
	// 压缩后计量而不是把 total_bytes 抄过来充数。
	local := writeWorkspace(t, map[string]string{
		"a.txt":     strings.Repeat("hello workspace\n", 4096),
		"sub/b.txt": strings.Repeat("world\n", 4096),
	})
	r, fc := workspaceModeRunner(t, local, "/work/shadow-tar-bytes")
	tarBytes, transferred, err := r.pushWorkspaceWithMode(
		context.Background(), fc, "test", local, "/work/shadow-tar-bytes", 0)
	if err != nil {
		t.Fatal(err)
	}
	if transferred || fc.pushed != 0 {
		t.Fatalf("shadow 不得传输：transferred=%v PushDirStream 调用 %d", transferred, fc.pushed)
	}
	if tarBytes <= 0 {
		t.Fatalf("shadow 必须计量 would-be tar_bytes，返回 %d", tarBytes)
	}
	got := manifestSidecars(t, manifestDir)
	if len(got) != 1 {
		t.Fatalf("shadow 必须落 1 个 manifest，实际 %d", len(got))
	}
	raw, err := os.ReadFile(manifestDir + "/" + got[0].Name())
	if err != nil {
		t.Fatal(err)
	}
	var rec struct {
		Phase      string `json:"phase"`
		TotalBytes int64  `json:"total_bytes"`
		TarBytes   int64  `json:"tar_bytes"`
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatal(err)
	}
	if rec.Phase != "shadow" {
		t.Fatalf("phase 应为 shadow，实际 %q：%s", rec.Phase, raw)
	}
	if rec.TarBytes != tarBytes {
		t.Fatalf("manifest tar_bytes=%d 与返回值 %d 不一致：%s", rec.TarBytes, tarBytes, raw)
	}
	if rec.TarBytes >= rec.TotalBytes {
		t.Fatalf("高可压缩内容 tar_bytes=%d 应 < total_bytes=%d（疑似抄 total 充数）",
			rec.TarBytes, rec.TotalBytes)
	}
	// 独立复算：同一 TarGz 口径直算 discard 字节数，必须与 manifest 相等。
	cw := &countingWriter{w: io.Discard}
	if err := archive.TarGz(cw, local, archive.Options{MaxFileSize: workspaceManifestMaxFileBytes}); err != nil {
		t.Fatal(err)
	}
	if cw.n != rec.TarBytes {
		t.Fatalf("manifest tar_bytes=%d，独立 TarGz 复算 %d", rec.TarBytes, cw.n)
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
