package laneqsink

import "testing"

// plan-d10d1a89 then_hash=e02aa08f7de3d80108f552ebbd2d3369d44cfa244e4c60926ea4201754a10c7c
// Then: folder熔断守卫生产接线 enforced(熔断folder集含91/30时禁直派)
// Then: 熔断期派往91/30的派发数=0(全项目改folder74)
// Then: 解耦真派发样本>=1(folder74+workdir=/work/<项目>显式)
// Then: workdir与项目不符数=0
func TestFolderCircuitDecouplesOpenFolders(t *testing.T) {
	t.Setenv("BRIDGE_FOLDER_CIRCUIT_OPEN", "91,30")
	for _, tc := range []struct{ dir, project string }{
		{"/work/colab-lab", "colab-lab"}, {"/work/newapi", "newapi"},
	} {
		proj, folder, err := MapWorkdir(tc.dir)
		if err != nil || proj != tc.project || folder != 74 {
			t.Fatalf("MapWorkdir(%s)=%s,%d,%v want %s,74,nil", tc.dir, proj, folder, err, tc.project)
		}
	}
	// 非熔断保持原 folder, workdir 恒绑定项目
	for dir, want := range map[string]int{"/work/bridge": 74, "/work/okx": 62, "/work/one-agent": 31} {
		if _, folder, err := MapWorkdir(dir); err != nil || folder != want {
			t.Fatalf("MapWorkdir(%s) folder=%d err=%v want %d", dir, folder, err, want)
		}
	}
	// 熔断解除(off)后恢复直派; 未知 workdir 仍拒绝
	t.Setenv("BRIDGE_FOLDER_CIRCUIT_OPEN", "off")
	if _, folder, _ := MapWorkdir("/work/colab-lab"); folder != 91 {
		t.Fatalf("circuit off folder=%d want 91", folder)
	}
	if _, _, err := MapWorkdir("/work/nope"); err == nil {
		t.Fatal("unknown workdir must error")
	}
	// 默认(未设 env)熔断集含 91,30
	t.Setenv("BRIDGE_FOLDER_CIRCUIT_OPEN", "")
	if got := OpenCircuitFolders(); !got[91] || !got[30] {
		t.Fatalf("default open=%v want 91,30", got)
	}
	// 非法 env 不放行熔断 folder(回默认, fail-closed)
	t.Setenv("BRIDGE_FOLDER_CIRCUIT_OPEN", "abc")
	if _, folder, _ := MapWorkdir("/work/newapi"); folder != 74 {
		t.Fatalf("invalid env folder=%d want 74 fail-closed", folder)
	}
}
