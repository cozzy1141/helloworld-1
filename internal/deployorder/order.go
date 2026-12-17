// Package deployorder implements the deploy sequencing state machine shared
// with the deploy manifest schema (version=1 JSON shape).
package deployorder

import (
	"errors"
	"time"
)

type Verdict string

const (
	PASS    Verdict = "PASS"
	FAIL    Verdict = "FAIL"
	UNKNOWN Verdict = "UNKNOWN"
)

type Phase string

const (
	PhaseNew              Phase = "new"
	PhaseLeaseStaged      Phase = "lease_staged"
	PhasePreAccepted      Phase = "pre_accepted"
	PhaseApplied          Phase = "applied"
	PhaseDone             Phase = "done"
	PhaseRollbackRequired Phase = "rollback_required"
	PhaseRolledBack       Phase = "rolled_back"
	PhaseStoppedUnknown   Phase = "stopped_unknown"
	PhaseEscaped          Phase = "escaped"
)

type Component struct {
	Tag     string `json:"tag,omitempty"`
	Version string `json:"version,omitempty"`
	SHA256  string `json:"sha256"`
}

type Components struct {
	BridgeImage  Component `json:"bridge_image"`
	AcpRemote    Component `json:"acp_remote"`
	LeaseBin     Component `json:"lease_bin"`
	LocalBin     Component `json:"local_bin"`
	ColabHarness Component `json:"colab_harness"`
}

type ConfigKey struct {
	Name   string `json:"name"`
	Source string `json:"source"`
	Hash   string `json:"hash"`
}

type Config struct {
	Keys []ConfigKey `json:"keys"`
}

type Manifest struct {
	Version    int            `json:"version"`
	CreatedAt  string         `json:"created_at"`
	ReleaseID  string         `json:"release_id"`
	Components Components     `json:"components"`
	Config     Config         `json:"config"`
	KnownGood  *string        `json:"known_good"`
	Rollback   map[string]any `json:"rollback"`
}

type RelaySpec struct {
	User                  string `json:"user"`
	EnvFile               string `json:"env_file"`
	McpRelayOverrideMount string `json:"mcp_relay_override_mount"`
}

type Runtime struct {
	Image       string    `json:"image"`
	AcpRemote   string    `json:"acp_remote"`
	LeaseVolume string    `json:"lease_volume"`
	ConfigHash  string    `json:"config_hash"`
	Relay       RelaySpec `json:"relay"`
}

type Backend interface {
	Snapshot() Runtime
	StageLeaseVolume(m *Manifest) error
	AcceptLease(phase string) Verdict
	ReplaceContainerAndAcpRemote(m *Manifest) error
	RollbackAll(previous Runtime, m *Manifest) error
}

type Options struct {
	StatePath    string
	DryRun       bool
	EscapeHatch  bool
	EscapeReason string
	Now          func() time.Time
}

type StateRecord struct {
	Version   int     `json:"version"`
	ReleaseID string  `json:"release_id"`
	Phase     Phase   `json:"phase"`
	Previous  Runtime `json:"previous"`
	Verdict   Verdict `json:"verdict,omitempty"`
	Escaped   bool    `json:"escaped,omitempty"`
	Reason    string  `json:"reason,omitempty"`
	UpdatedAt string  `json:"updated_at"`
}

type Result struct {
	Status    Verdict  `json:"status"`
	Phase     Phase    `json:"phase"`
	ReleaseID string   `json:"release_id"`
	Steps     []string `json:"steps"`
	DryRun    bool     `json:"dry_run,omitempty"`
	Escaped   bool     `json:"escaped,omitempty"`
	Error     string   `json:"error,omitempty"`
}

func ReadManifest(path string) (*Manifest, error) {
	return nil, errors.New("deployorder: not implemented (checkpoint stub)")
}

func Run(m *Manifest, backend Backend, opts Options) (*Result, error) {
	if m == nil || backend == nil {
		return nil, errors.New("deployorder: manifest and backend required")
	}
	// Checkpoint stub: deliberately keeps the pre-fix order bug (applies even
	// when pre-acceptance says FAIL) so the FAIL_TO_PASS tests stay red.
	_ = backend.StageLeaseVolume(m)
	_ = backend.AcceptLease("pre")
	_ = backend.ReplaceContainerAndAcpRemote(m)
	v := backend.AcceptLease("post")
	if v == FAIL {
		// old partial rollback only touched the image
		r := backend.Snapshot()
		r.Image = "old"
		_ = r
	}
	return &Result{Status: v, Phase: PhaseDone, ReleaseID: m.ReleaseID}, nil
}

func RunFile(manifestPath string, backend Backend, opts Options) (*Result, error) {
	m, err := ReadManifest(manifestPath)
	if err != nil {
		return nil, err
	}
	return Run(m, backend, opts)
}
