// Package envelope is the settlement envelope of the minimal kernel:
// one task row settles only through this shape. Reports never sign.
package envelope

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"
)

type State string

const (
	Deliverable State = "deliverable"
	Blocked     State = "blocked"
	Unverified  State = "unverified"
)

type Handle struct {
	Layer string `json:"layer"`
	Ref   string `json:"ref"`
}

type Envelope struct {
	TaskID       string   `json:"task_id"`
	Owner        string   `json:"owner"`
	Deadline     string   `json:"deadline"`
	Round        int      `json:"round"`
	ThenHash     string   `json:"then_hash"`
	TestPatchSHA string   `json:"test_patch_sha"`
	ImplPatchSHA string   `json:"impl_patch_sha"`
	F2P          []string `json:"f2p"`
	P2P          []string `json:"p2p"`
	Verdict      string   `json:"verdict"`
	Reasons      []string `json:"reasons,omitempty"`
	Warnings     []string `json:"warnings,omitempty"`
	Handles      []Handle `json:"handles"`
	TS           string   `json:"ts,omitempty"`
	RunID        string   `json:"run_id,omitempty"`
}

func isSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil && s == strings.ToLower(s)
}

// Validate signs the tri-state. Blocked (explicit contradiction) beats
// warn-unverified beats deliverable; missing evidence is unverified.
func (e Envelope) Validate() (State, []string) {
	var blocked, missing []string
	if e.Round < 1 || e.Round > 3 {
		blocked = append(blocked, "round_out_of_bounds")
	}
	if !isSHA256(e.ThenHash) {
		blocked = append(blocked, "then_hash_not_frozen")
	}
	if e.Owner == "" {
		blocked = append(blocked, "owner_missing")
	}
	if _, err := time.Parse(time.RFC3339, e.Deadline); err != nil {
		blocked = append(blocked, "deadline_not_rfc3339")
	}
	switch State(e.Verdict) {
	case Deliverable, Blocked, Unverified:
	default:
		blocked = append(blocked, "verdict_not_tristate")
	}
	if len(blocked) > 0 {
		return Blocked, blocked
	}
	if State(e.Verdict) == Blocked {
		if len(e.Reasons) == 0 {
			return Unverified, []string{"blocked_without_reason"}
		}
		return Blocked, e.Reasons
	}
	layers := map[string]bool{}
	for _, h := range e.Handles {
		if h.Ref != "" {
			layers[h.Layer] = true
		}
	}
	for _, m := range []struct {
		ok     bool
		reason string
	}{
		{isSHA256(e.TestPatchSHA) && isSHA256(e.ImplPatchSHA), "patch_sha_missing"},
		{len(e.F2P) > 0, "f2p_missing"},
		{len(e.P2P) > 0, "p2p_missing"},
		{layers["L2"], "l2_handle_missing"},
		{layers["L3"], "l3_handle_missing"},
	} {
		if !m.ok {
			missing = append(missing, m.reason)
		}
	}
	if len(missing) > 0 {
		return Unverified, missing
	}
	if len(e.Warnings) > 0 {
		return Unverified, []string{"warn_present"}
	}
	if State(e.Verdict) != Deliverable {
		return Unverified, []string{"verdict_not_deliverable"}
	}
	return Deliverable, nil
}

// ParseJSON is strict: unknown fields (incl. report/report_claim) reject.
func ParseJSON(b []byte) (Envelope, error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var e Envelope
	if err := dec.Decode(&e); err != nil {
		return Envelope{}, fmt.Errorf("envelope parse: %w", err)
	}
	return e, nil
}

// Hash is the canonical content hash; volatile ts/run_id excluded.
func (e Envelope) Hash() string {
	c := e
	c.TS, c.RunID = "", ""
	c.F2P, c.P2P = sorted(c.F2P), sorted(c.P2P)
	c.Reasons, c.Warnings = sorted(c.Reasons), sorted(c.Warnings)
	c.Handles = slices.Clone(c.Handles)
	slices.SortFunc(c.Handles, func(a, b Handle) int {
		if a.Layer != b.Layer {
			return strings.Compare(a.Layer, b.Layer)
		}
		return strings.Compare(a.Ref, b.Ref)
	})
	b, _ := json.Marshal(c)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// sorted copies before sorting so Hash never mutates the receiver.
func sorted(in []string) []string {
	out := slices.Clone(in)
	slices.Sort(out)
	return out
}
