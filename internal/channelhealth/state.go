package channelhealth

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/stickland1101/bridge/internal/fslock"
	"github.com/stickland1101/bridge/internal/fsutil"
)

const stateVersion = 1

// ChannelState is the persisted breaker state for one channel.
type ChannelState struct {
	ID                  string         `json:"id"`
	State               CircuitState   `json:"state"`
	Classification      Classification `json:"classification"`
	ConsecutiveFailures int            `json:"consecutive_failures"`
	LastProbeAtMS       int64          `json:"last_probe_at_ms"`
	LastOKAtMS          int64          `json:"last_ok_at_ms,omitempty"`
	CooldownUntilMS     int64          `json:"cooldown_until_ms,omitempty"`
	LastError           string         `json:"last_error,omitempty"`
	ConfigHash          string         `json:"config_hash,omitempty"`
	ObservedPass        bool           `json:"observed_pass"`
	Quota               int            `json:"quota"`
	LastTransitionAtMS  int64          `json:"last_transition_at_ms,omitempty"`
	LastEventPath       string         `json:"last_event_path,omitempty"`
}

// StateFile is the persisted state document. Missing file = empty state.
type StateFile struct {
	Version   int                      `json:"version"`
	UpdatedAt int64                    `json:"updated_at_ms"`
	Channels  map[string]*ChannelState `json:"channels"`
}

func newState() *StateFile {
	return &StateFile{Version: stateVersion, Channels: map[string]*ChannelState{}}
}

// LoadState reads path. A missing file is empty state and not an error.
func LoadState(path string) (*StateFile, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return newState(), nil
		}
		return newState(), err
	}
	var st StateFile
	if len(raw) == 0 {
		return newState(), nil
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return newState(), fmt.Errorf("channel-health state decode %s: %w", path, err)
	}
	if st.Version == 0 {
		st.Version = stateVersion
	}
	if st.Channels == nil {
		st.Channels = map[string]*ChannelState{}
	}
	return &st, nil
}

// SaveState atomically replaces path (0600). Caller should usually hold the
// state lock via withStateLock.
func SaveState(path string, st *StateFile) error {
	if path == "" {
		return fmt.Errorf("channel-health state path empty")
	}
	if st.Version == 0 {
		st.Version = stateVersion
	}
	if st.Channels == nil {
		st.Channels = map[string]*ChannelState{}
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return fsutil.WriteFileAtomic(path, data, 0o600)
}
