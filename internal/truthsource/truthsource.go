// Package truthsource converges the colab supply truth sources into one
// projection. Ownership (db-truth-source-unify): vault.json is the credential
// truth, rotation.json is scheduling config, state.json is runtime state, and
// the unified DB stores only this projection. Credential values are never
// read into the projection; only entry key counts. A missing vault is
// UNKNOWN (Accounts nil), never a synthetic zero.
package truthsource

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

const (
	StatusOK      = "ok"
	StatusUnknown = "UNKNOWN"
)

// Projection is the single accounts view consumers render.
type Projection struct {
	Status     string `json:"status"`
	Accounts   *int   `json:"accounts,omitempty"`
	Rotation   *int   `json:"rotation_accounts,omitempty"`
	State      *int   `json:"state_accounts,omitempty"`
	Consistent bool   `json:"consistent"`
	Source     string `json:"source"`
}

func countVault(dir string) (int, bool) {
	raw, err := os.ReadFile(filepath.Join(dir, "vault.json"))
	if err != nil {
		return 0, false
	}
	var v struct {
		Entries map[string]json.RawMessage `json:"entries"`
	}
	if json.Unmarshal(raw, &v) != nil || v.Entries == nil {
		return 0, false
	}
	n := 0
	for k := range v.Entries {
		if strings.HasPrefix(k, "colab/account/") {
			n++
		}
	}
	return n, true
}

func countAccounts(dir, name string) *int {
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return nil
	}
	var v struct {
		Accounts map[string]json.RawMessage `json:"accounts"`
	}
	if json.Unmarshal(raw, &v) != nil || v.Accounts == nil {
		return nil
	}
	n := len(v.Accounts)
	return &n
}

// Project reads the three colab-lab files in dir and returns the converged
// projection. Vault wins on mismatch; mismatch is flagged, not hidden.
func Project(dir string) Projection {
	p := Projection{Status: StatusUnknown, Source: "vault.json"}
	p.Rotation = countAccounts(dir, "rotation.json")
	p.State = countAccounts(dir, "state.json")
	n, ok := countVault(dir)
	if !ok {
		return p
	}
	p.Status = StatusOK
	p.Accounts = &n
	p.Consistent = (p.Rotation == nil || *p.Rotation == n) && (p.State == nil || *p.State == n)
	return p
}

// DefaultDir resolves the colab-lab config dir (env override wins).
func DefaultDir() string {
	if d := os.Getenv("BRIDGE_COLAB_CONFIG_DIR"); d != "" {
		return d
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".config", "colab-lab")
}
