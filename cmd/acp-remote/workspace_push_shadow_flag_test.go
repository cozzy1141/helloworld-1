package main

import (
	"context"
	"os"
	"strings"
	"testing"
)

// BRIDGE_PUSH_SHADOW 是 relay 层的新开关：默认关；显式开启时 bridge-push
// 只观察并落真实 manifest 行，不造 tar、不传输。现网形态（没有这个 env 的
// 解析/透传）下本夹具先红，实现最小接线后转绿。
//
// 红线：
//   - 默认关：未设置时保持 BRIDGE_WORKSPACE_PUSH_MODE 原语义（这里默认 on）；
//   - 开启后即使 mode 是 on（或空），也必须走 shadow；
//   - off 仍是最高优先级：显式 off 不因 shadow 开关而变成观察；
//   - shadow 必须落 1 个 phase=shadow 的真实 manifest 行，而不是只打日志。
func TestWorkspacePushShadowFlagForcesShadow(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "on")
	t.Setenv("BRIDGE_PUSH_SHADOW", "1")
	local := writeWorkspace(t, map[string]string{"a.txt": "hello", "sub/b.txt": "world"})
	r, fc := workspaceModeRunner(t, local, "/work/push-shadow")
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/push-shadow", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 0 {
		t.Fatalf("push-shadow 只观察不传输，PushDirStream 调用 %d", fc.pushed)
	}
	got := manifestSidecars(t, manifestDir)
	if len(got) != 1 {
		t.Fatalf("push-shadow 必须落 1 个真实 manifest 行，实际 %d", len(got))
	}
	raw, err := os.ReadFile(manifestDir + "/" + got[0].Name())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"phase": "shadow"`) || !strings.Contains(string(raw), `"mode": "shadow"`) {
		t.Fatalf("manifest 应为 phase=mode=shadow 的真实行：%s", raw)
	}
}

func TestWorkspacePushShadowFlagDefaultsOff(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "on")
	t.Setenv("BRIDGE_PUSH_SHADOW", "")
	local := writeWorkspace(t, map[string]string{"a.txt": "hello"})
	r, fc := workspaceModeRunner(t, local, "/work/push-shadow-off")
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/push-shadow-off", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 1 {
		t.Fatalf("未设置 BRIDGE_PUSH_SHADOW 时应保持 on 语义，PushDirStream 调用 %d", fc.pushed)
	}
}

func TestWorkspacePushShadowFlagDoesNotOverrideOff(t *testing.T) {
	manifestDir := t.TempDir()
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MANIFEST_DIR", manifestDir)
	t.Setenv("BRIDGE_WORKSPACE_PUSH_MODE", "off")
	t.Setenv("BRIDGE_PUSH_SHADOW", "1")
	local := writeWorkspace(t, map[string]string{"a.txt": "hello"})
	r, fc := workspaceModeRunner(t, local, "/work/push-shadow-explicit-off")
	if err := r.pushWorkspaceNowFrom(context.Background(), fc, local, "/work/push-shadow-explicit-off", nil, false); err != nil {
		t.Fatal(err)
	}
	if fc.pushed != 0 {
		t.Fatalf("off 仍应最高优先级，PushDirStream 调用 %d", fc.pushed)
	}
	if got := manifestSidecars(t, manifestDir); len(got) != 0 {
		t.Fatalf("off 不得落 manifest，实际 %d", len(got))
	}
}
