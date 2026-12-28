package artifact

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"time"
)

// OverrideExitState is the machine verdict for retiring the temporary
// ~/.config/bridge/artifacts.json override created when the embedded
// manifest expected a pi-acp-pkg sha256 the bridge-artifacts source repo
// had not published yet (embedded 3a806950…, source still 1477fc85…).
// The override freezes the whole manifest, so it must be deleted as soon
// as — and only when — the source catches up with the embedded manifest.
type OverrideExitState string

const (
	OverrideNone                  OverrideExitState = "no_override"
	OverrideReadyToDelete         OverrideExitState = "ready_to_delete"
	OverrideKeep                  OverrideExitState = "keep_override"
	OverrideUnknown               OverrideExitState = "unknown"
	OverrideBlockedSourceMismatch OverrideExitState = "blocked_source_mismatch"
	OverrideBlockedDrift          OverrideExitState = "blocked_override_drift"
	OverrideBlockedMissing        OverrideExitState = "blocked_missing_artifact"
)

// OverrideArtifactName is the artifact whose sha drift forced the override.
const OverrideArtifactName = "pi-acp-pkg"

// OverrideExitVerdict is the judge output. CanDelete is true only for
// OverrideReadyToDelete; every other state keeps the override untouched.
type OverrideExitVerdict struct {
	State      OverrideExitState `json:"state"`
	CanDelete  bool              `json:"can_delete"`
	Reasons    []string          `json:"reasons"`
	BackupPath string            `json:"backup_path,omitempty"`
}

func findSpec(m *Manifest, name string) (Spec, bool) {
	if m == nil {
		return Spec{}, false
	}
	for _, s := range m.Artifacts {
		if s.Name == name {
			return s, true
		}
	}
	return Spec{}, false
}

// blankPiSHA copies m with the pi-acp-pkg sha256 cleared, so two
// manifests compare equal iff they differ only in that one field. Any
// other difference means the override carries deliberate local changes;
// deleting it would lose them.
func blankPiSHA(m *Manifest) Manifest {
	out := *m
	out.Artifacts = append([]Spec(nil), m.Artifacts...)
	for i := range out.Artifacts {
		if out.Artifacts[i].Name == OverrideArtifactName {
			out.Artifacts[i].SHA256 = ""
		}
	}
	return out
}

func overrideOnlyPiSHA(embedded, override *Manifest) bool {
	return reflect.DeepEqual(blankPiSHA(embedded), blankPiSHA(override))
}

func verdict(state OverrideExitState, reason string) OverrideExitVerdict {
	return OverrideExitVerdict{State: state, CanDelete: state == OverrideReadyToDelete, Reasons: []string{reason}}
}

// JudgeOverrideExit decides whether the temporary override may be deleted.
// sourceSHA256 is the sha256 of the artifact file currently published by
// the source repo (bridge-artifacts). Unknown source never deletes.
func JudgeOverrideExit(embedded, override *Manifest, sourceSHA256 string) OverrideExitVerdict {
	if override == nil {
		return verdict(OverrideNone, "no override manifest present")
	}
	emb, okE := findSpec(embedded, OverrideArtifactName)
	ovr, okO := findSpec(override, OverrideArtifactName)
	if !okE || !okO {
		return verdict(OverrideBlockedMissing,
			fmt.Sprintf("%s missing embedded=%v override=%v", OverrideArtifactName, okE, okO))
	}
	source := strings.ToLower(strings.TrimSpace(sourceSHA256))
	if !shaRe.MatchString(source) {
		return verdict(OverrideUnknown,
			"source sha256 unknown/invalid; keep override, never delete on missing evidence")
	}
	if !overrideOnlyPiSHA(embedded, override) {
		return verdict(OverrideBlockedDrift,
			"override differs from embedded beyond pi-acp-pkg sha256; reconcile manually before deleting")
	}
	switch {
	case source == emb.SHA256:
		return verdict(OverrideReadyToDelete,
			"source sha256 == embedded pi-acp-pkg sha256; override redundant, delete and re-run ensure")
	case source == ovr.SHA256:
		return verdict(OverrideKeep,
			"source still publishes override (old) sha256; embedded manifest ahead of source repo")
	default:
		return verdict(OverrideBlockedSourceMismatch,
			"source sha256 matches neither embedded nor override; update embedded manifest first")
	}
}

// RemoveOverrideIfReady is the guarded exit path: judge first; only when
// ready, move the override to a timestamped backup, run ensureVerify
// (the caller's artifacts-ensure re-run), and restore the override
// byte-for-byte if verification fails. Non-ready verdicts touch nothing.
func RemoveOverrideIfReady(path string, embedded *Manifest, sourceSHA256 string, ensureVerify func() error) (OverrideExitVerdict, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return JudgeOverrideExit(embedded, nil, sourceSHA256), nil
		}
		return verdict(OverrideUnknown, "read override: "+err.Error()), err
	}
	var override Manifest
	if err := json.Unmarshal(raw, &override); err != nil {
		return verdict(OverrideUnknown, "parse override: "+err.Error()), err
	}
	v := JudgeOverrideExit(embedded, &override, sourceSHA256)
	if !v.CanDelete {
		return v, nil
	}
	backup := fmt.Sprintf("%s.bak-override-exit-%s", path, time.Now().UTC().Format("20060102-150405"))
	if err := os.Rename(path, backup); err != nil {
		return v, fmt.Errorf("backup override: %w", err)
	}
	v.BackupPath = backup
	if ensureVerify != nil {
		if err := ensureVerify(); err != nil {
			if rerr := os.Rename(backup, path); rerr != nil {
				return v, fmt.Errorf("ensure after override removal failed: %v; rollback also failed: %w", err, rerr)
			}
			v.BackupPath = ""
			return v, fmt.Errorf("ensure after override removal failed, override restored: %w", err)
		}
	}
	return v, nil
}
