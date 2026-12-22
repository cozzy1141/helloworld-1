// Package trunk implements the minimal trunk-based combination gate:
// deterministic train formation, candidate tree construction from short
// branches, whole-tree gate evaluation with a tree-hash cache, and a shadow
// lander that records a would-land decision without pushing main.
package trunk

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
)

// Change states in the queue state machine.
const (
	ChangeQueued  = "QUEUED"
	ChangeInTrain = "IN_TRAIN"
	ChangeLanded  = "LANDED"
	ChangeGateRed = "GATE_RED"
)

// Verdict is a gate outcome. UNKNOWN is never PASS.
type Verdict string

const (
	VerdictGreen   Verdict = "GREEN"
	VerdictRed     Verdict = "RED"
	VerdictUnknown Verdict = "UNKNOWN"
)

// Operator switches for the lander. Both default off (denied closed).
const (
	EnvTrunkLandEnabled = "TRUNK_LAND_ENABLED"
	EnvTrunkLandReal    = "TRUNK_LAND_REAL"
)

// Land denial codes. They are stable strings so audit rows are reason-able.
const (
	CodeLandDisabled  = "land-disabled"
	CodeTrainNotGreen = "train-not-green"
	CodeTreeMismatch  = "tree-mismatch"
	CodeMainAdvanced  = "main-advanced"
	CodeRepoDenied    = "repo-not-whitelisted"
	CodeInvalidOID    = "invalid-oid"
	CodePushFailed    = "push-failed"
)

var (
	// ErrCandidateConflict classifies a short-branch diff that no longer
	// applies to the combined candidate tree.
	ErrCandidateConflict = errors.New("trunk: candidate conflict")
	// ErrInvalidInput is a usage/config error.
	ErrInvalidInput = errors.New("trunk: invalid input")
)

// Change is one short-lived branch waiting to enter main.
type Change struct {
	ChangeID   string   `json:"change_id"`
	Repo       string   `json:"repo,omitempty"`
	Branch     string   `json:"branch"`
	LaneID     string   `json:"lane_id,omitempty"`
	HeadSHA    string   `json:"head_sha,omitempty"`
	State      string   `json:"state"`
	P0         bool     `json:"p0,omitempty"`
	QueuedAtMS int64    `json:"queued_at_ms,omitempty"`
	DependsOn  []string `json:"depends_on,omitempty"`
}

// Train is one ordered batch of changes tested on one combined tree.
type Train struct {
	TrainID     string   `json:"train_id"`
	Repo        string   `json:"repo"`
	Reason      string   `json:"reason"`
	Changes     []Change `json:"changes"`
	CreatedAtMS int64    `json:"created_at_ms"`
}

// ChangeIDs returns the ordered change ids.
func (t Train) ChangeIDs() []string {
	out := make([]string, 0, len(t.Changes))
	for _, c := range t.Changes {
		out = append(out, c.ChangeID)
	}
	return out
}

// isHexOID reports whether s is a non-zero hex object id (7..64 chars).
func isHexOID(s string) bool {
	if len(s) < 7 || len(s) > 64 {
		return false
	}
	allZero := true
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= '0' && c <= '9':
		case c >= 'a' && c <= 'f':
		case c >= 'A' && c <= 'F':
		default:
			return false
		}
		if c != '0' {
			allZero = false
		}
	}
	return !allZero
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s = strings.TrimSpace(s); s != "" {
			return s
		}
	}
	return ""
}

func envTruthy(env map[string]string, key string) bool {
	v := ""
	if env != nil {
		v = env[key]
	} else {
		v = os.Getenv(key)
	}
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

func unixMilli(now func() time.Time) int64 {
	if now == nil {
		return time.Now().UTC().UnixMilli()
	}
	return now().UTC().UnixMilli()
}

func validateCandidate(c Candidate) error {
	if !isHexOID(c.ParentSHA) {
		return fmt.Errorf("%w: candidate parent sha %q", ErrInvalidInput, c.ParentSHA)
	}
	if !isHexOID(c.HeadSHA) {
		return fmt.Errorf("%w: candidate head sha %q", ErrInvalidInput, c.HeadSHA)
	}
	if !isHexOID(c.TreeHash) {
		return fmt.Errorf("%w: candidate tree hash %q", ErrInvalidInput, c.TreeHash)
	}
	return nil
}

// Context is accepted everywhere so callers can bound git/gate work.
var _ = context.Background
