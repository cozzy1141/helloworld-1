package dashcollect

import (
	"os"
	"testing"
)

// TestMain isolates the package from the host's live bridge state.
//
// CollectOnce with ProviderStatusDirs=nil deliberately derives the
// production discovery dirs, including ~/.local/state/colab-lab/
// provider-status and ~/.config/bridge/provider-status.d (§2.1: the
// publisher writes there, the collector must see it). On a host that
// actually runs colab-lab, that dir holds a real kaggle.json roster, so
// fixture-only tests collected 5 extra dynamic components (rows=7 want
// 2; missing-source tests saw components present with 5 rows). Point
// HOME at a fresh temp dir and clear the env overrides that bypass
// HOME; tests that need discovery set HOME/env or ProviderStatusDirs
// explicitly (see dash21_fix_test.go).
func TestMain(m *testing.M) {
	home, err := os.MkdirTemp("", "dashcollect-test-home-")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(home)
	if err := os.Setenv("HOME", home); err != nil {
		panic(err)
	}
	for _, key := range []string{
		"BRIDGE_PROVIDER_STATUS_DIR",
		"COLAB_LAB_PROVIDER_STATUS_DIR",
		"COLAB_LAB_STATE",
		"BRIDGE_DB",
		"BRIDGE_STATE_DIR",
		"BRIDGE_COLAB_LEASE",
		"BRIDGE_KAGGLE_LEASE",
		"BRIDGE_MODELSCOPE_LEASE",
		"BRIDGE_SUPPLY_WATCH_DISABLED",
	} {
		_ = os.Unsetenv(key)
	}
	os.Exit(m.Run())
}
