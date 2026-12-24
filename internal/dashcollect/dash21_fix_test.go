package dashcollect

import (
	"os"
	"path/filepath"
	"testing"
)

// §2.1 生产回读 2026-12-25: 三池 online 全 UNKNOWN。dash 读侧 discovery
// 含 colab-lab state/provider-status 与 provider-status.d，collector 推导
// 此前只有租约同级目录，发布器写 colab-lab state 时 collector 永远看不见。
func TestResolveProviderStatusDirsIncludesColabLabState(t *testing.T) {
	home := t.TempDir()
	state := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("COLAB_LAB_STATE", state)
	t.Setenv("BRIDGE_PROVIDER_STATUS_DIR", "")
	t.Setenv("COLAB_LAB_PROVIDER_STATUS_DIR", "")
	for _, d := range []string{
		filepath.Join(state, "provider-status"),
		filepath.Join(home, ".config", "bridge", "provider-status.d"),
	} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	dirs := resolveProviderStatusDirs(Options{
		ColabLeasePath: filepath.Join(home, ".config", "bridge", "colab-lease.json"),
	})
	want := map[string]bool{
		filepath.Join(home, ".config", "bridge", "provider-status"):   false,
		filepath.Join(state, "provider-status"):                        false,
		filepath.Join(home, ".config", "bridge", "provider-status.d"): false,
	}
	for _, d := range dirs {
		if _, ok := want[d]; ok {
			want[d] = true
		}
	}
	for d, found := range want {
		if !found {
			t.Fatalf("resolveProviderStatusDirs missing %s, got %v", d, dirs)
		}
	}
}
