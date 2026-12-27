package dash

import (
	"os"
	"testing"
)

// TestMain isolates the package from the host's live bridge state.
//
// Production defaults deliberately read under $HOME when a Config path is
// left empty: bridge.db (supply/shadow reads in Snapshot), provider-status
// discovery (~/.local/state/colab-lab/provider-status, provider-status.d),
// executor policy dir, colab/kaggle lease files and codeg transcripts.
// On a host that actually runs bridge/colab-lab those files exist, so
// unisolated tests observed production rows (extra cards, ~435KB of
// bridge.db reads inside Refresh) and failed only there. Point HOME at a
// fresh temp dir and clear the env overrides that bypass HOME, so empty
// Config paths resolve to missing files. Tests that need a specific HOME
// or env value still override with t.Setenv.
func TestMain(m *testing.M) {
	home, err := os.MkdirTemp("", "dash-test-home-")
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
		"COLAB_LAB_SENTINEL_STATE",
		"BRIDGE_DB",
		"BRIDGE_STATE_DIR",
		"BRIDGE_DB_WRITE",
		"CODEG_ACP_TRANSCRIPTS",
		"BRIDGE_COLAB_LEASE",
		"BRIDGE_COLAB_CONTROL",
		"BRIDGE_COLAB_HEALTH",
		"BRIDGE_KAGGLE_LEASE",
		"BRIDGE_KAGGLE_BUDGET",
		"BRIDGE_MODELSCOPE_LEASE",
		"BRIDGE_LEASE_PARAMS",
		"BRIDGE_EXECUTOR_CONFIG_DIR",
		"BRIDGE_DASH_DB_READ_MARKER",
		"BRIDGE_DASH_DB_READ_SHADOW_LEDGER",
		"BRIDGE_DASH_DB_READ_RESIDUAL_ALLOW",
		"BRIDGE_DASH_DB_READ_DISABLED",
		"BRIDGE_SUPPLY_WATCH_DISABLED",
		"BRIDGE_TEMP_KEYS_MODELS",
		"BRIDGE_TEMP_KEY_GATE_DISABLED",
		"BRIDGE_TEMP_KEY_GATE_INTERVAL",
		"BRIDGE_TEMP_KEY_SHADOW_LOG",
		"BRIDGE_CRED_AUDIT_JSONL",
		"BRIDGE_PI_CRED_KEY_FILE",
		"BRIDGE_PI_CRED_STORE",
		"PI_CODING_AGENT_DIR",
	} {
		_ = os.Unsetenv(key)
	}
	os.Exit(m.Run())
}
